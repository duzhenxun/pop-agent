package cn.xs25.popagent.voice

import android.util.Base64
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.util.ArrayDeque
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

data class AndroidLoopConfig(
  val baseUrl: String,
  val token: String,
  val clientId: String,
  @Volatile var engine: String? = null,
  @Volatile var conversationId: String? = null,
  @Volatile var autoLoop: Boolean = true,
  @Volatile var ttsProvider: String? = null,
  @Volatile var ttsVoice: String? = null,
  @Volatile var ttsRate: Double? = null
)

interface AndroidNativeLoopCallbacks {
  fun onPhaseChange(phase: String)
  fun onSubtitle(text: String, fullText: String? = null)
  fun onApproval(requestId: String, toolName: String, argsSummary: String)
  fun onError(code: String, message: String)
  fun playAudioSegmentBlocking(base64: String, format: String): Boolean
  fun playSystemTtsBlocking(text: String): Boolean
  fun stopAudioPlayback()
  fun resumeListening()
  fun updateNotification(title: String)
}

/**
 * Android 原生锁屏自治对话循环（与 iOS `PopVoiceCallNativeLoop.swift` 对等）：
 * 在 Kotlin 后台线程中直接维护 OkHttp WebSocket、RPC 发包与 `/api/tts/stream` 逐行流式读取，
 * 避免熄屏后 RN JS 线程休眠导致对话断流。
 */
class PopVoiceCallNativeLoop(private val callbacks: AndroidNativeLoopCallbacks) {
  private val httpClient = OkHttpClient.Builder()
    .pingInterval(20, TimeUnit.SECONDS)
    .connectTimeout(15, TimeUnit.SECONDS)
    .readTimeout(0, TimeUnit.MILLISECONDS)
    .build()

  private val executor = Executors.newCachedThreadPool()
  private val reqSeq = AtomicInteger(0)
  private val active = AtomicBoolean(false)
  private val speechCancelled = AtomicBoolean(false)

  @Volatile private var config: AndroidLoopConfig? = null
  @Volatile private var ws: WebSocket? = null
  @Volatile private var activeTtsCall: okhttp3.Call? = null
  @Volatile private var waitingReply = false
  @Volatile private var lastSpokenMsgId: String? = null
  @Volatile private var lastNotifiedApprovalId: String? = null
  @Volatile private var lastRunningStatus: String = "idle"

  private class QueuedSentence(
    val text: String,
    @Volatile var call: okhttp3.Call? = null,
    @Volatile var future: Future<Pair<ByteArray, String>?>? = null
  ) {
    fun cancel() {
      call?.cancel()
      call = null
      future?.cancel(true)
      future = null
    }
  }

  // 实时流式边生成边播报状态（统一由 streamLock 保护）
  private val streamLock = Any()
  private var streamMessageId: String? = null
  private var streamRawText: String = ""
  private var streamQueueCursor: Int = 0
  private var streamSpokenChars: Int = 0
  private var streamBudgetReached: Boolean = false
  private var streamDidEnqueueAny: Boolean = false
  private var streamTurnFinished: Boolean = false
  private var liveWorkerToken: Int = -1
  private var speechSessionToken: Int = 0
  private val pendingSentences = ArrayDeque<QueuedSentence>()
  private var currentFetchItem: QueuedSentence? = null
  private val maxSpokenSummaryChars: Int = 160

  val isActive: Boolean
    get() = active.get()

  fun start(cfg: AndroidLoopConfig) {
    stop()
    config = cfg
    active.set(true)
    waitingReply = false
    lastSpokenMsgId = null
    lastNotifiedApprovalId = null
    connectWs()
  }

  fun stop() {
    active.set(false)
    waitingReply = false
    cancelCurrentSpeech()
    ws?.close(1000, "session stopped")
    ws = null
  }

  fun updateConfig(
    engine: String? = null,
    conversationId: String? = null,
    autoLoop: Boolean? = null,
    ttsProvider: String? = null,
    ttsVoice: String? = null,
    ttsRate: Double? = null
  ) {
    val cfg = config ?: return
    val engineChanged = !engine.isNullOrEmpty() && engine != cfg.engine
    val convChanged = !conversationId.isNullOrEmpty() && conversationId != cfg.conversationId
    if (!engine.isNullOrEmpty()) cfg.engine = engine
    if (!conversationId.isNullOrEmpty()) cfg.conversationId = conversationId
    if (autoLoop != null) cfg.autoLoop = autoLoop
    if (ttsProvider != null) cfg.ttsProvider = ttsProvider.ifEmpty { null }
    if (ttsVoice != null) cfg.ttsVoice = ttsVoice.ifEmpty { null }
    if (ttsRate != null && ttsRate in 0.5..2.0) cfg.ttsRate = ttsRate
    if (active.get() && (engineChanged || convChanged)) {
      lastSpokenMsgId = null
      bindTargetContextAsync(cfg)
    }
  }

  private fun bindTargetContextAsync(cfg: AndroidLoopConfig) {
    executor.execute {
      val eng = cfg.engine?.trim().orEmpty()
      if (eng.isNotEmpty()) {
        val body = JSONObject().apply {
          put("id", "android-native-${reqSeq.incrementAndGet()}")
          put("type", "set_engine")
          put("payload", JSONObject().apply { put("engine", eng) })
        }
        postRpc(cfg, body)
      }
      val conv = cfg.conversationId?.trim().orEmpty()
      if (conv.isNotEmpty()) {
        val body = JSONObject().apply {
          put("id", "android-native-${reqSeq.incrementAndGet()}")
          put("type", "switch_conversation")
          put("payload", JSONObject().apply { put("conversationId", conv) })
        }
        postRpc(cfg, body)
      }
    }
  }

  fun cancelCurrentSpeech() {
    speechCancelled.set(true)
    synchronized(streamLock) {
      speechSessionToken += 1
      resetStreamingTurnLocked()
      waitingReply = false
    }
    activeTtsCall?.cancel()
    activeTtsCall = null
    callbacks.stopAudioPlayback()
  }

  private fun resetStreamingTurnLocked() {
    streamMessageId = null
    streamRawText = ""
    streamQueueCursor = 0
    streamSpokenChars = 0
    streamBudgetReached = false
    streamDidEnqueueAny = false
    streamTurnFinished = false
    currentFetchItem?.cancel()
    currentFetchItem = null
    while (pendingSentences.isNotEmpty()) {
      pendingSentences.removeFirst().cancel()
    }
  }

  fun handleUtteranceFinal(text: String) {
    val trimmed = text.trim()
    val cfg = config ?: return
    if (!active.get() || trimmed.isEmpty()) return

    cancelCurrentSpeech()
    speechCancelled.set(false)
    waitingReply = true
    val mode = if (lastRunningStatus == "streaming") "steer" else "now"
    callbacks.onPhaseChange("thinking")
    callbacks.updateNotification("电脑端正在执行…")

    executor.execute {
      val inner = JSONObject().apply {
        put("text", trimmed)
        put("mode", mode)
      }
      val body = JSONObject().apply {
        put("id", "android-native-${reqSeq.incrementAndGet()}")
        put("type", "send_message")
        put("payload", inner)
      }
      val ok = postRpc(cfg, body)
      if (!ok) {
        waitingReply = false
        callbacks.onPhaseChange("idle")
      }
    }
  }

  private fun connectWs() {
    val cfg = config ?: return
    if (!active.get()) return

    val wsBase = cfg.baseUrl.replaceFirst("^https://".toRegex(), "wss://")
      .replaceFirst("^http://".toRegex(), "ws://")
      .trimEnd('/')
    val url = "$wsBase/ws?client=${cfg.clientId}&slim=1"
    val request = Request.Builder()
      .url(url)
      .header("Authorization", "Bearer ${cfg.token}")
      .build()

    ws = httpClient.newWebSocket(request, object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) {
        bindTargetContextAsync(cfg)
        executor.execute {
          val getState = JSONObject().apply {
            put("id", "android-native-${reqSeq.incrementAndGet()}")
            put("type", "get_state")
          }
          postRpc(cfg, getState)
        }
      }

      override fun onMessage(webSocket: WebSocket, text: String) {
        handleServerMessage(text)
      }

      override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
        if (code == 4001 || code == 4401 || code == 4403) {
          stop()
          callbacks.onError("auth.revoked", "设备已被桌面端移除，请重新扫码配对")
          return
        }
        scheduleReconnect()
      }

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        scheduleReconnect()
      }
    })
  }

  private fun scheduleReconnect() {
    if (!active.get()) return
    executor.execute {
      try {
        Thread.sleep(2000)
      } catch (_: InterruptedException) {
        return@execute
      }
      if (active.get()) connectWs()
    }
  }

  private fun handleServerMessage(raw: String) {
    if (!active.get()) return
    val obj = try { JSONObject(raw) } catch (_: Exception) { return }
    if (obj.optString("type") != "event") return
    val eventName = obj.optString("event", "")

    // 实时文本增量（message_delta）：不等整轮结束，边生成边分句进 TTS 队列秒播
    if (eventName == "message_delta") {
      val delta = obj.optString("text", "")
      if (delta.isEmpty()) return
      val convId = obj.optString("conversationId", "")
      val msgId = obj.optString("messageId", "")
      val cfg = config ?: return
      synchronized(streamLock) {
        if (!active.get() || !waitingReply) return
        val targetConv = cfg.conversationId
        if (!targetConv.isNullOrEmpty() && convId.isNotEmpty() && convId != targetConv) return
        if (msgId.isNotEmpty() && msgId != streamMessageId) {
          streamMessageId = msgId
        }
        handleLiveTextDeltaLocked(cfg, delta)
      }
      return
    }

    if (eventName != "snapshot") return
    val snapshot = obj.optJSONObject("snapshot") ?: return

    val running = snapshot.optJSONObject("running")
    if (running != null) {
      lastRunningStatus = running.optString("status", "idle")
    }
    val activeObj = snapshot.optJSONObject("active")
    val convId = activeObj?.optString("conversationId", "")
    if (!convId.isNullOrEmpty()) config?.conversationId = convId

    val byConv = snapshot.optJSONObject("runningByConversation")
    val trackedConvId = config?.conversationId
    if (!trackedConvId.isNullOrEmpty() && byConv != null) {
      val convRunning = byConv.optJSONObject(trackedConvId)
      if (convRunning != null) {
        lastRunningStatus = convRunning.optString("status", lastRunningStatus)
      } else if (lastRunningStatus != "idle") {
        lastRunningStatus = "idle"
      }
    }

    val approval = snapshot.optJSONObject("pendingApproval")
    if (approval != null) {
      val reqId = approval.optString("requestId", "")
      if (reqId.isNotEmpty() && reqId != lastNotifiedApprovalId) {
        lastNotifiedApprovalId = reqId
        val toolName = approval.optString("toolName", "工具调用")
        val argsSummary = approval.optString("argsSummary", "")
        callbacks.updateNotification("⚠️ 需要审批：$toolName")
        callbacks.onApproval(reqId, toolName, argsSummary)
        executor.execute {
          callbacks.playSystemTtsBlocking("电脑端需要你审批 $toolName，请确认。")
        }
      }
    } else {
      lastNotifiedApprovalId = null
    }

    val latest = extractLastAssistant(activeObj)
    if (lastSpokenMsgId == null) {
      lastSpokenMsgId = latest?.first ?: ""
      return
    }
    if (waitingReply && lastRunningStatus == "idle" && latest != null && latest.first != lastSpokenMsgId) {
      lastSpokenMsgId = latest.first
      waitingReply = false
      val cfg = config ?: return
      val alreadyStreaming = synchronized(streamLock) { streamDidEnqueueAny }
      if (alreadyStreaming) {
        synchronized(streamLock) {
          finishLiveStreamingTurnLocked(cfg, latest.second)
        }
      } else {
        startStreamingTts(cfg, latest.second)
      }
    }
  }

  private fun extractLastAssistant(activeObj: JSONObject?): Pair<String, String>? {
    val messages = activeObj?.optJSONArray("messages") ?: return null
    for (i in messages.length() - 1 downTo 0) {
      val msg = messages.optJSONObject(i) ?: continue
      if (msg.optString("role") != "assistant") continue
      val id = msg.optString("id", "")
      val blocks = msg.optJSONArray("blocks") ?: continue
      val texts = mutableListOf<String>()
      for (j in 0 until blocks.length()) {
        val block = blocks.optJSONObject(j) ?: continue
        if (block.optString("kind") == "text") {
          val t = block.optString("text", "").trim()
          if (t.isNotEmpty()) texts.add(t)
        }
      }
      if (texts.isNotEmpty()) return Pair(id, texts.joinToString("\n"))
    }
    return null
  }

  private fun postRpc(cfg: AndroidLoopConfig, body: JSONObject): Boolean {
    val request = Request.Builder()
      .url("${cfg.baseUrl.trimEnd('/')}/api/rpc")
      .header("Authorization", "Bearer ${cfg.token}")
      .header("x-agent-client", cfg.clientId)
      .post(body.toString().toRequestBody("application/json; charset=utf-8".toMediaType()))
      .build()
    return try {
      httpClient.newCall(request).execute().use { res ->
        if (res.code == 401) {
          callbacks.onError("auth.revoked", "设备登录已失效，请重新扫码配对")
          return false
        }
        if (res.code == 503) {
          callbacks.onError("host.offline", "目标电脑当前离线或已休眠")
          return false
        }
        res.isSuccessful
      }
    } catch (e: Exception) {
      callbacks.onError("rpc.network", e.message ?: "网络异常")
      false
    }
  }

  private fun stripMarkdownForDisplay(input: String): String {
    var text = input.replace("\r\n", "\n").replace("\r", "\n")
    text = text.replace(Regex("""\[{2,}\s*(?:action|suggest)\s*:[^\]]*\]{2,}""", RegexOption.IGNORE_CASE), "")
    text = text.replace(Regex("""```[\s\S]*?(?:```|$)"""), "\n")
    text = text.replace(Regex("""!\[[^\]]*\]\([^)]*\)"""), "")
    text = text.replace(Regex("""\[([^\]]+)\]\([^)]+\)"""), "$1")
    text = text.replace(Regex("""\b(?:https?|file)://\S+""", RegexOption.IGNORE_CASE), "")
    text = text.replace(Regex("""<[^>]+>"""), "")
    text = text.replace(Regex("""(?m)^\s*[-*_]{3,}\s*$"""), "")
    text = text.replace(Regex("""(?m)^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$"""), "")
    text = text.replace("|", " ")
    text = text.replace(Regex("""(?m)^\s{0,3}#{1,6}\s+"""), "")
    text = text.replace(Regex("""(?m)^\s{0,3}>\s?"""), "")
    text = text.replace(Regex("""(?m)^\s*[-*+•]\s+\[[ xX]\]\s+"""), "")
    text = text.replace(Regex("""(?m)^\s*[-*+•]\s+"""), "")
    text = text.replace(Regex("""`+([^`\n]+)`+"""), "$1")
    text = text.replace(Regex("""(\*\*\*|\*\*|__|~~)(.*?)\1"""), "$2")
    text = text.replace(Regex("""[*`~]+"""), "")
    text = text.replace(Regex("""(^|\s)#{1,6}(?=\s|$)"""), "$1")
    return text.lines()
      .map { it.replace(Regex("""[ \t]{2,}"""), " ").trim() }
      .joinToString("\n")
      .replace(Regex("""\n{3,}"""), "\n\n")
      .trim()
  }

  private fun extractKeyPointsForFallback(input: String, maxChars: Int = 220): String {
    val cleaned = stripMarkdownForDisplay(input)
    if (cleaned.isEmpty()) return if (input.contains("```")) "代码已经生成好了，详情请看屏幕。" else ""
    val flat = cleaned.replace(Regex("""\n+"""), "。")
      .replace(Regex("""([。！？!?；;，,：:])\s*。+"""), "$1")
      .trim()
    if (flat.length <= maxChars) return flat
    val prefix = flat.take(maxChars)
    val minCut = (maxChars * 0.45).toInt()
    val idx = prefix.lastIndexOfAny(charArrayOf('。', '！', '？', '!', '?', '；', ';'))
    return if (idx >= minCut) prefix.substring(0, idx + 1) else "$prefix。"
  }

  // MARK: - 实时流式分句 TTS 流水线（边收 message_delta 边出声）

  private val lowPriorityHeadingRegex = Regex(
    """^(?:详细|细节|修改文件|修改内容|改动明细|变更清单|代码|日志|输出|验证|验证步骤|参考|附录|details?|diff|logs?|files?\s+changed|verification)""",
    RegexOption.IGNORE_CASE
  )

  private fun stripTablesAndLowPrioritySections(raw: String): String {
    val normalized = raw.replace("\r\n", "\n").replace("\r", "\n")
    val out = mutableListOf<String>()
    var skipping = false
    for (rawLine in normalized.lines()) {
      val trimmed = rawLine.trim()
      if (trimmed.startsWith("|") && trimmed.endsWith("|")) continue
      val plainHeading = trimmed.replace(Regex("""^#{1,6}\s+"""), "")
      if (lowPriorityHeadingRegex.containsMatchIn(plainHeading)) {
        skipping = true
        continue
      }
      if (!skipping) out.add(rawLine)
    }
    return out.joinToString("\n")
  }

  private fun popNextSpeakableChunk(
    text: String,
    allowCommaBreak: Boolean,
    flushTail: Boolean
  ): Pair<String, Int>? {
    if (text.isEmpty()) return null
    val strongStops = setOf('。', '！', '？', '!', '?', '；', ';', '\n')
    val softStops = setOf('，', ',', '：')

    for (idx in text.indices) {
      val ch = text[idx]
      if (ch in strongStops && idx >= 5) {
        val piece = text.substring(0, idx + 1).trim()
        if (piece.isNotEmpty()) return Pair(piece, idx + 1)
      }
      if (allowCommaBreak && ch in softStops && idx >= 18) {
        val piece = text.substring(0, idx + 1).trim()
        if (piece.isNotEmpty()) return Pair(piece, idx + 1)
      }
      if (idx >= 56 && (ch in softStops || ch == ' ')) {
        val piece = text.substring(0, idx + 1).trim()
        if (piece.isNotEmpty()) return Pair(piece, idx + 1)
      }
    }

    if (flushTail) {
      val piece = text.trim()
      if (piece.isNotEmpty()) return Pair(piece, text.length)
    }
    return null
  }

  private fun handleLiveTextDeltaLocked(cfg: AndroidLoopConfig, delta: String) {
    streamRawText += delta
    val cleanedFull = stripMarkdownForDisplay(streamRawText)
    if (cleanedFull.isNotEmpty()) {
      callbacks.onSubtitle(cleanedFull, cleanedFull)
    }

    // 处于未闭合代码块内时暂停抽句，等代码块闭合后再继续
    val fenceCount = streamRawText.split("```").size - 1
    if (fenceCount % 2 == 1) return
    if (streamBudgetReached) return

    val filtered = stripTablesAndLowPrioritySections(streamRawText)
    val speakable = stripMarkdownForDisplay(filtered)
    if (speakable.length <= streamQueueCursor) return

    val remaining = speakable.substring(streamQueueCursor)
    val isFirst = !streamDidEnqueueAny
    val chunk = popNextSpeakableChunk(remaining, allowCommaBreak = isFirst, flushTail = false) ?: return
    streamQueueCursor += chunk.second
    enqueueLiveSentenceLocked(cfg, chunk.first, cleanedFull)
  }

  private fun finishLiveStreamingTurnLocked(cfg: AndroidLoopConfig, finalRawText: String) {
    val cleanedFull = stripMarkdownForDisplay(finalRawText)
    if (cleanedFull.isNotEmpty()) {
      callbacks.onSubtitle(cleanedFull, cleanedFull)
    }
    if (!streamBudgetReached) {
      val filtered = stripTablesAndLowPrioritySections(finalRawText)
      val speakable = stripMarkdownForDisplay(filtered)
      if (speakable.length > streamQueueCursor) {
        val remaining = speakable.substring(streamQueueCursor)
        val tail = popNextSpeakableChunk(remaining, allowCommaBreak = false, flushTail = true)
        if (tail != null) {
          streamQueueCursor += tail.second
          enqueueLiveSentenceLocked(cfg, tail.first, cleanedFull)
        }
      }
    }
    streamTurnFinished = true
    ensureLiveQueueWorkerLocked(cfg)
  }

  private fun enqueueLiveSentenceLocked(cfg: AndroidLoopConfig, sentence: String, fullText: String) {
    val cleaned = sentence.replace(Regex("""\n+"""), "。").trim()
    if (cleaned.length < 2) return

    val remainBudget = maxSpokenSummaryChars - streamSpokenChars
    if (remainBudget <= 0) {
      streamBudgetReached = true
      return
    }
    val toSpeak = when {
      cleaned.length > remainBudget && streamDidEnqueueAny -> {
        streamBudgetReached = true
        return
      }
      cleaned.length > remainBudget -> {
        streamBudgetReached = true
        "${cleaned.take(remainBudget)}。"
      }
      else -> {
        if (streamSpokenChars + cleaned.length >= maxSpokenSummaryChars) {
          streamBudgetReached = true
        }
        cleaned
      }
    }

    streamSpokenChars += toSpeak.length
    streamDidEnqueueAny = true
    val item = QueuedSentence(toSpeak)
    // 队列为空时立即并行预取（播第 N 句时自动预取刚到达的第 N+1 句），最多只超前 1 句避免打断浪费
    if (pendingSentences.isEmpty()) {
      startPrefetchForItem(cfg, item)
    }
    pendingSentences.addLast(item)
    callbacks.onPhaseChange("speaking")
    callbacks.updateNotification("正在语音播报…")
    callbacks.onSubtitle(toSpeak, fullText.ifEmpty { toSpeak })
    ensureLiveQueueWorkerLocked(cfg)
  }

  private fun startPrefetchForItem(cfg: AndroidLoopConfig, item: QueuedSentence) {
    if (item.future != null) return
    item.future = executor.submit(Callable {
      if (speechCancelled.get() || !active.get()) return@Callable null
      fetchSingleSentenceAudio(cfg, item)
    })
  }

  private fun ensureLiveQueueWorkerLocked(cfg: AndroidLoopConfig) {
    val token = speechSessionToken
    if (liveWorkerToken == token) return
    liveWorkerToken = token

    executor.execute {
      var wasCancelled = false
      try {
        while (active.get() && !speechCancelled.get()) {
          val next: Triple<QueuedSentence?, Boolean, Boolean> = synchronized(streamLock) {
            if (!active.get() || speechSessionToken != token) {
              Triple(null, true, false)
            } else if (pendingSentences.isNotEmpty()) {
              val head = pendingSentences.removeFirst()
              if (head.future == null) startPrefetchForItem(cfg, head)
              currentFetchItem = head
              // 取出第 N 句的同时，若第 N+1 句已在队列中则立刻并行预取其音频，消除句间停顿
              val nextHead = pendingSentences.peekFirst()
              if (nextHead != null && nextHead.future == null) {
                startPrefetchForItem(cfg, nextHead)
              }
              Triple(head, streamTurnFinished, true)
            } else {
              Triple(null, streamTurnFinished || streamBudgetReached, true)
            }
          }
          if (!next.third) {
            wasCancelled = true
            break
          }
          val item = next.first
          if (item == null) {
            if (next.second) break
            try {
              Thread.sleep(60)
            } catch (_: InterruptedException) {
              wasCancelled = true
              break
            }
            continue
          }

          val sentence = item.text
          val currentFull = synchronized(streamLock) { stripMarkdownForDisplay(streamRawText) }
          callbacks.onSubtitle(sentence, currentFull.ifEmpty { sentence })

          val audio = try {
            item.future?.get()
          } catch (_: Exception) {
            null
          }
          synchronized(streamLock) {
            if (currentFetchItem === item) currentFetchItem = null
          }
          if (speechCancelled.get() || !active.get()) {
            wasCancelled = true
            break
          }
          val cancelled = if (audio != null) {
            val b64 = Base64.encodeToString(audio.first, Base64.NO_WRAP)
            callbacks.playAudioSegmentBlocking(b64, audio.second)
          } else {
            callbacks.playSystemTtsBlocking(sentence)
          }
          if (cancelled || speechCancelled.get()) {
            wasCancelled = true
            break
          }
        }
      } finally {
        val shouldResume = synchronized(streamLock) {
          if (liveWorkerToken == token) liveWorkerToken = -1
          active.get() && speechSessionToken == token && !wasCancelled && !speechCancelled.get()
        }
        if (shouldResume) {
          if (cfg.autoLoop) {
            callbacks.onPhaseChange("listening")
            callbacks.resumeListening()
          } else {
            callbacks.onPhaseChange("idle")
          }
        }
      }
    }
  }

  /** 单句直连 `/api/tts/speak` 获取原始二进制音频（每个预取项各自持有 Call，互不覆盖，打断可全部秒取消） */
  private fun fetchSingleSentenceAudio(cfg: AndroidLoopConfig, item: QueuedSentence): Pair<ByteArray, String>? {
    val body = JSONObject().apply {
      put("text", item.text)
      if (!cfg.ttsProvider.isNullOrEmpty()) put("provider", cfg.ttsProvider)
      if (!cfg.ttsVoice.isNullOrEmpty()) put("voice", cfg.ttsVoice)
      if (cfg.ttsRate != null) put("rate", cfg.ttsRate)
    }
    val request = Request.Builder()
      .url("${cfg.baseUrl.trimEnd('/')}/api/tts/speak")
      .header("Authorization", "Bearer ${cfg.token}")
      .header("x-agent-client", cfg.clientId)
      .post(body.toString().toRequestBody("application/json; charset=utf-8".toMediaType()))
      .build()

    val call = httpClient.newCall(request)
    item.call = call
    return try {
      call.execute().use { res ->
        if (!res.isSuccessful) return null
        val bytes = res.body?.bytes() ?: return null
        if (bytes.isEmpty()) return null
        val ct = res.header("Content-Type", "") ?: ""
        val fmt = if (ct.contains("wav", ignoreCase = true)) "wav" else "mp3"
        Pair(bytes, fmt)
      }
    } catch (_: Exception) {
      null
    } finally {
      if (item.call === call) item.call = null
    }
  }

  private fun startStreamingTts(cfg: AndroidLoopConfig, text: String) {
    cancelCurrentSpeech()
    speechCancelled.set(false)
    val cleanedFull = stripMarkdownForDisplay(text)
    val fallbackSpoken = extractKeyPointsForFallback(text)
    val displayFull = cleanedFull.ifEmpty { fallbackSpoken }
    callbacks.onPhaseChange("speaking")
    callbacks.onSubtitle(fallbackSpoken.ifEmpty { displayFull }, displayFull)
    callbacks.updateNotification("正在语音播报…")

    executor.execute {
      var playedAny = false
      var wasCancelled = false
      var latestFullText = displayFull

      val body = JSONObject().apply {
        put("text", text)
        put("concise", true)
        if (!cfg.ttsProvider.isNullOrEmpty()) put("provider", cfg.ttsProvider)
        if (!cfg.ttsVoice.isNullOrEmpty()) put("voice", cfg.ttsVoice)
        if (cfg.ttsRate != null) put("rate", cfg.ttsRate)
      }
      val request = Request.Builder()
        .url("${cfg.baseUrl.trimEnd('/')}/api/tts/stream")
        .header("Authorization", "Bearer ${cfg.token}")
        .header("x-agent-client", cfg.clientId)
        .post(body.toString().toRequestBody("application/json; charset=utf-8".toMediaType()))
        .build()

      val call = httpClient.newCall(request)
      activeTtsCall = call
      try {
        call.execute().use { res ->
          if (res.isSuccessful && res.body != null) {
            BufferedReader(InputStreamReader(res.body!!.byteStream(), Charsets.UTF_8)).use { reader ->
              while (!speechCancelled.get() && active.get()) {
                val line = reader.readLine() ?: break
                val trimmed = line.trim()
                if (trimmed.isEmpty()) continue
                val frame = try { JSONObject(trimmed) } catch (_: Exception) { continue }
                when (frame.optString("type")) {
                  "meta" -> {
                    val metaFull = frame.optString("fullText", "")
                    if (metaFull.isNotEmpty()) latestFullText = metaFull
                    val metaSpoken = frame.optString("spokenText", "")
                    if (metaSpoken.isNotEmpty()) callbacks.onSubtitle(metaSpoken, latestFullText)
                  }
                  "audio" -> {
                    val b64 = frame.optString("audioBase64", "")
                    if (b64.isEmpty()) continue
                    playedAny = true
                    val segText = frame.optString("text", "")
                    if (segText.isNotEmpty()) callbacks.onSubtitle(segText, latestFullText)
                    val fmt = if (frame.optString("contentType", "").contains("wav")) "wav" else "mp3"
                    val cancelled = callbacks.playAudioSegmentBlocking(b64, fmt)
                    if (cancelled || speechCancelled.get()) {
                      wasCancelled = true
                      break
                    }
                  }
                }
              }
            }
          }
        }
      } catch (_: Exception) {
        if (speechCancelled.get()) wasCancelled = true
      } finally {
        if (activeTtsCall === call) activeTtsCall = null
      }

      if (!playedAny && !wasCancelled && !speechCancelled.get() && active.get()) {
        wasCancelled = callbacks.playSystemTtsBlocking(fallbackSpoken.ifEmpty { displayFull })
      }

      if (active.get() && !wasCancelled && !speechCancelled.get()) {
        if (cfg.autoLoop) {
          callbacks.onPhaseChange("listening")
          callbacks.resumeListening()
        } else {
          callbacks.onPhaseChange("idle")
        }
      }
    }
  }
}
