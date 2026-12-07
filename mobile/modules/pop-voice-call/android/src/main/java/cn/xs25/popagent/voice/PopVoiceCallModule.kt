package cn.xs25.popagent.voice

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioManager
import android.media.MediaPlayer
import androidx.core.content.ContextCompat
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Base64
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.Locale
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicBoolean

class PopVoiceCallModule : Module() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var speechRecognizer: SpeechRecognizer? = null
  private var mediaPlayer: MediaPlayer? = null
  private var tts: TextToSpeech? = null
  private var localeTag: String = "zh-CN"
  private var sessionAppName: String = "PopAgent"
  private var sessionTitle: String = "PopAgent 语音通话"
  private var sessionArtist: String = "PopAgent"
  private var sessionArtworkUri: String? = null
  private var sessionBaseUrl: String = ""
  private var sessionToken: String = ""
  // 用户请求的 ASR 策略："auto"（优先系统，失败自动降级电脑端） | "server"（强制电脑端） | "system"（强制系统）
  @Volatile private var requestedAsrMode: String = "auto"
  // 当前实际生效的 ASR 引擎："system" | "server"
  @Volatile private var activeAsrEngine: String = "system"
  @Volatile private var sessionRunning: Boolean = false
  @Volatile private var isListeningActive: Boolean = false
  private var activeSpeakPromise: Promise? = null
  private var activeBlockingLatch: CountDownLatch? = null
  private val activeBlockingCancelled = AtomicBoolean(false)
  private var utteranceStartMs: Long = 0

  private val serverAsr: AndroidServerAsrRecorder = AndroidServerAsrRecorder(object : ServerAsrCallbacks {
    override fun onLevel(db: Double, speaking: Boolean) {
      sendEvent("onLevel", mapOf("db" to db, "speaking" to speaking))
    }

    override fun onSpeechStarted() {
      sendEvent("onPartialTranscript", mapOf("text" to "正在收音…"))
    }

    override fun onTranscribing() {
      sendEvent("onPhaseChange", mapOf("phase" to "transcribing"))
      sendEvent("onPartialTranscript", mapOf("text" to "电脑端识别中…"))
    }

    override fun onResult(text: String, durationMs: Long) {
      isListeningActive = false
      val handledByNative = nativeLoop.isActive
      if (handledByNative) {
        nativeLoop.handleUtteranceFinal(text)
      }
      sendEvent(
        "onUtteranceFinal",
        mapOf("text" to text, "durationMs" to durationMs.toDouble(), "handledByNative" to handledByNative)
      )
    }

    override fun onEmpty() {
      if (!sessionRunning || !isListeningActive) return
      sendEvent("onPartialTranscript", mapOf("text" to ""))
      sendEvent("onPhaseChange", mapOf("phase" to "listening"))
      scheduleServerAsrRestart()
    }

    override fun onError(code: String, message: String) {
      if (!sessionRunning) return
      isListeningActive = false
      sendEvent("onPhaseChange", mapOf("phase" to "idle"))
      sendEvent("onSessionError", mapOf("code" to code, "message" to message))
    }
  })

  private fun scheduleServerAsrRestart() {
    mainHandler.postDelayed({
      if (sessionRunning && isListeningActive && activeAsrEngine == "server") {
        serverAsr.start(sessionBaseUrl, sessionToken)
      }
    }, 150)
  }

  private val nativeLoop = PopVoiceCallNativeLoop(object : AndroidNativeLoopCallbacks {
    override fun onPhaseChange(phase: String) {
      sendEvent("onPhaseChange", mapOf("phase" to phase))
    }

    override fun onSubtitle(text: String, fullText: String?) {
      val payload = mutableMapOf<String, Any>("text" to text)
      if (!fullText.isNullOrEmpty()) payload["fullText"] = fullText
      sendEvent("onSubtitle", payload)
    }

    override fun onApproval(requestId: String, toolName: String, argsSummary: String) {
      sendEvent("onNativeApproval", mapOf("requestId" to requestId, "toolName" to toolName, "argsSummary" to argsSummary))
    }

    override fun onError(code: String, message: String) {
      sendEvent("onSessionError", mapOf("code" to code, "message" to message))
    }

    override fun playAudioSegmentBlocking(base64: String, format: String): Boolean {
      val context = appContext.reactContext ?: return true
      val latch = CountDownLatch(1)
      activeBlockingCancelled.set(false)
      activeBlockingLatch = latch
      mainHandler.post {
        playBase64Internal(context, base64, format, promise = null, onDone = { cancelled ->
          activeBlockingCancelled.set(cancelled)
          latch.countDown()
        })
      }
      try {
        latch.await()
      } catch (_: InterruptedException) {
        return true
      } finally {
        if (activeBlockingLatch === latch) activeBlockingLatch = null
      }
      return activeBlockingCancelled.get()
    }

    override fun playSystemTtsBlocking(text: String): Boolean {
      val context = appContext.reactContext ?: return true
      val latch = CountDownLatch(1)
      activeBlockingCancelled.set(false)
      activeBlockingLatch = latch
      mainHandler.post {
        playSystemTtsInternal(context, text, 0.52, localeTag, promise = null, onDone = { cancelled ->
          activeBlockingCancelled.set(cancelled)
          latch.countDown()
        })
      }
      try {
        latch.await()
      } catch (_: InterruptedException) {
        return true
      } finally {
        if (activeBlockingLatch === latch) activeBlockingLatch = null
      }
      return activeBlockingCancelled.get()
    }

    override fun stopAudioPlayback() {
      stopSpeakingInternal(cancelled = true)
    }

    override fun resumeListening() {
      startListeningInternal()
    }

    override fun updateNotification(title: String) {
      val context = appContext.reactContext ?: return
      PopVoiceCallService.start(context, title, sessionArtist, sessionAppName, sessionArtworkUri)
    }
  })

  override fun definition() = ModuleDefinition {
    Name("PopVoiceCall")

    Events(
      "onLevel",
      "onPartialTranscript",
      "onUtteranceFinal",
      "onBargeIn",
      "onSpeakStart",
      "onSpeakEnd",
      "onRemoteControl",
      "onPhaseChange",
      "onSubtitle",
      "onNativeApproval",
      "onSessionError",
      "onAsrModeChange"
    )

    AsyncFunction("startSession") { config: Map<String, Any?>?, promise: Promise ->
      val context = appContext.reactContext ?: run {
        promise.reject("NO_CONTEXT", "React context unavailable", null)
        return@AsyncFunction
      }
      val hasMic = ContextCompat.checkSelfPermission(
        context,
        Manifest.permission.RECORD_AUDIO
      ) == PackageManager.PERMISSION_GRANTED
      if (!hasMic) {
        promise.reject("PERMISSION_DENIED", "未授予麦克风权限，请在系统设置中开启后重试", null)
        return@AsyncFunction
      }
      localeTag = (config?.get("locale") as? String)?.takeIf { it.isNotBlank() } ?: "zh-CN"
      sessionAppName = (config?.get("appName") as? String)?.takeIf { it.isNotBlank() } ?: "PopAgent"
      sessionTitle = (config?.get("title") as? String)?.takeIf { it.isNotBlank() } ?: "PopAgent 语音通话"
      sessionArtist = (config?.get("artist") as? String)?.takeIf { it.isNotBlank() } ?: "PopAgent"
      sessionArtworkUri = (config?.get("artworkUri") as? String)?.takeIf { it.isNotBlank() }

      val dictationOnly = (config?.get("dictationOnly") as? Boolean) ?: false
      val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
      if (!dictationOnly) {
        audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
        @Suppress("DEPRECATION")
        audioManager.isSpeakerphoneOn = (config?.get("speakerEnabled") as? Boolean) ?: true
      }

      // 注册锁屏通知栏按钮回调（「打断说话」/「挂断」）
      PopVoiceCallService.onNotificationAction = { action ->
        when (action) {
          "hangup" -> {
            stopSessionInternal(context)
            sendEvent("onRemoteControl", mapOf("action" to "hangup"))
          }
          "toggle" -> {
            nativeLoop.cancelCurrentSpeech()
            startListeningInternal()
            sendEvent("onRemoteControl", mapOf("action" to "toggle"))
          }
        }
      }

      PopVoiceCallService.start(context, sessionTitle, sessionArtist, sessionAppName, sessionArtworkUri)

      val baseUrl = (config?.get("baseUrl") as? String)?.trim().orEmpty()
      val token = (config?.get("token") as? String)?.trim().orEmpty()
      sessionBaseUrl = baseUrl.trimEnd('/')
      sessionToken = token
      sessionRunning = true
      isListeningActive = false

      val speechThresh = (config?.get("speechThresholdDb") as? Number)?.toDouble() ?: -24.0
      val silenceMs = (config?.get("silenceMs") as? Number)?.toLong() ?: 1600L
      serverAsr.updateVad(speechThresh, silenceMs)

      val reqMode = normalizeAsrMode(config?.get("asrMode") as? String)
      requestedAsrMode = reqMode
      val systemAvailable = SpeechRecognizer.isRecognitionAvailable(context)
      val canUseServer = sessionBaseUrl.isNotEmpty() && sessionToken.isNotEmpty()
      val (resolvedActive, fellBack, fallbackDetail) = when {
        reqMode == "server" && canUseServer -> Triple("server", false, "")
        reqMode == "system" -> Triple("system", false, "")
        !systemAvailable && canUseServer -> Triple("server", true, "当前手机无可用系统语音服务，已自动切换电脑端识别")
        else -> Triple("system", false, "")
      }
      activeAsrEngine = resolvedActive
      emitAsrModeChange(fallback = fellBack, detail = fallbackDetail)

      var nativeLoopActive = false
      if (!dictationOnly && baseUrl.isNotEmpty() && token.isNotEmpty()) {
        val clientId = (config?.get("clientId") as? String)?.takeIf { it.isNotBlank() }
          ?: "android-voice-${UUID.randomUUID().toString().take(8)}"
        nativeLoop.start(
          AndroidLoopConfig(
            baseUrl = baseUrl.trimEnd('/'),
            token = token,
            clientId = clientId,
            engine = config?.get("engine") as? String,
            conversationId = config?.get("conversationId") as? String,
            autoLoop = (config?.get("autoLoop") as? Boolean) ?: true,
            ttsProvider = config?.get("ttsProvider") as? String,
            ttsVoice = config?.get("ttsVoice") as? String,
            ttsRate = (config?.get("ttsRate") as? Number)?.toDouble()
          )
        )
        nativeLoopActive = true
      }

      promise.resolve(
        mapOf(
          "ok" to true,
          "onDeviceSupported" to systemAvailable,
          "nativeLoopActive" to nativeLoopActive,
          "activeAsr" to activeAsrEngine
        )
      )
    }

    AsyncFunction("stopSession") {
      appContext.reactContext?.let { stopSessionInternal(it) }
    }

    Function("updateNativeLoop") { patch: Map<String, Any?>? ->
      nativeLoop.updateConfig(
        engine = patch?.get("engine") as? String,
        conversationId = patch?.get("conversationId") as? String,
        autoLoop = patch?.get("autoLoop") as? Boolean,
        ttsProvider = patch?.get("ttsProvider") as? String,
        ttsVoice = patch?.get("ttsVoice") as? String,
        ttsRate = (patch?.get("ttsRate") as? Number)?.toDouble()
      )
    }

    AsyncFunction("startListening") {
      nativeLoop.cancelCurrentSpeech()
      startListeningInternal()
    }

    AsyncFunction("stopListening") {
      if (activeAsrEngine == "server") {
        serverAsr.flushNow()
      } else {
        mainHandler.post {
          speechRecognizer?.stopListening()
        }
      }
    }

    Function("setAsrMode") { mode: String ->
      val nextMode = normalizeAsrMode(mode)
      requestedAsrMode = nextMode
      val context = appContext.reactContext
      val systemAvailable = context != null && SpeechRecognizer.isRecognitionAvailable(context)
      val canUseServer = sessionBaseUrl.isNotEmpty() && sessionToken.isNotEmpty()
      val (resolvedActive, fellBack, detail) = when {
        nextMode == "server" && canUseServer -> Triple("server", false, "")
        nextMode == "system" -> Triple("system", false, "")
        !systemAvailable && canUseServer -> Triple("server", true, "当前手机无可用系统语音服务，已自动切换电脑端识别")
        else -> Triple("system", false, "")
      }
      val engineChanged = resolvedActive != activeAsrEngine
      activeAsrEngine = resolvedActive
      emitAsrModeChange(fallback = fellBack, detail = detail)
      if (engineChanged && sessionRunning && isListeningActive) {
        startListeningInternal()
      }
    }

    AsyncFunction("speakAudioBase64") { base64: String, format: String?, promise: Promise ->
      val context = appContext.reactContext ?: run {
        promise.resolve(mapOf("cancelled" to true))
        return@AsyncFunction
      }
      playBase64Internal(context, base64, format ?: "mp3", promise, onDone = null)
    }

    AsyncFunction("speakSystemTts") { text: String, rate: Double?, language: String?, promise: Promise ->
      val context = appContext.reactContext ?: run {
        promise.resolve(mapOf("cancelled" to true))
        return@AsyncFunction
      }
      playSystemTtsInternal(context, text, rate ?: 0.52, language ?: localeTag, promise, onDone = null)
    }

    AsyncFunction("stopSpeaking") {
      nativeLoop.cancelCurrentSpeech()
    }

    Function("setSpeakerEnabled") { enabled: Boolean ->
      appContext.reactContext?.let { context ->
        val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        @Suppress("DEPRECATION")
        if (audioManager != null) audioManager.isSpeakerphoneOn = enabled
      }
    }

    Function("setSensitivity") { speechThresholdDb: Double, _: Double ->
      serverAsr.updateVad(speechThresholdDb, 1600L)
    }

    Function("copyText") { text: String ->
      appContext.reactContext?.let { context ->
        mainHandler.post {
          val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return@post
          cm.setPrimaryClip(ClipData.newPlainText("PopAgent", text))
        }
      }
    }

    Function("setArtwork") { uri: String? ->
      sessionArtworkUri = uri?.takeIf { it.isNotBlank() }
      appContext.reactContext?.let { context ->
        PopVoiceCallService.start(context, sessionTitle, sessionArtist, sessionAppName, sessionArtworkUri)
      }
    }

    Function("updateNowPlaying") { title: String, subtitle: String?, _isPlaying: Boolean? ->
      appContext.reactContext?.let { context ->
        PopVoiceCallService.start(context, title, subtitle ?: sessionArtist, sessionAppName, sessionArtworkUri)
      }
    }

    OnDestroy {
      appContext.reactContext?.let { stopSessionInternal(it) }
      tts?.shutdown()
      tts = null
    }
  }

  private fun normalizeAsrMode(raw: String?): String = when (raw?.trim()?.lowercase()) {
    "server" -> "server"
    "system" -> "system"
    else -> "auto"
  }

  private fun emitAsrModeChange(fallback: Boolean, detail: String) {
    sendEvent(
      "onAsrModeChange",
      mapOf(
        "mode" to requestedAsrMode,
        "active" to activeAsrEngine,
        "fallback" to fallback,
        "detail" to detail
      )
    )
  }

  private fun stopSessionInternal(context: Context) {
    sessionRunning = false
    isListeningActive = false
    PopVoiceCallService.onNotificationAction = null
    nativeLoop.stop()
    stopSpeakingInternal(cancelled = true)
    serverAsr.cancel()
    mainHandler.post {
      speechRecognizer?.cancel()
      speechRecognizer?.destroy()
      speechRecognizer = null
    }
    val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    audioManager.mode = AudioManager.MODE_NORMAL
    PopVoiceCallService.stop(context)
  }

  private fun startListeningInternal() {
    val context = appContext.reactContext ?: return
    stopSpeakingInternal(cancelled = true)
    serverAsr.cancel()
    isListeningActive = true

    if (activeAsrEngine == "server") {
      mainHandler.post {
        speechRecognizer?.cancel()
        speechRecognizer?.destroy()
        speechRecognizer = null
      }
      sendEvent("onPhaseChange", mapOf("phase" to "listening"))
      PopVoiceCallService.start(context, "正在聆听（电脑端识别）…", sessionArtist, sessionAppName, sessionArtworkUri)
      serverAsr.start(sessionBaseUrl, sessionToken)
      return
    }

    mainHandler.post {
      speechRecognizer?.destroy()
      speechRecognizer = null
      if (!SpeechRecognizer.isRecognitionAvailable(context)) {
        if (requestedAsrMode == "auto" && sessionBaseUrl.isNotEmpty() && sessionToken.isNotEmpty()) {
          activeAsrEngine = "server"
          emitAsrModeChange(fallback = true, detail = "系统语音服务不可用，已自动切换电脑端识别")
          startListeningInternal()
        } else {
          isListeningActive = false
          sendEvent("onSessionError", mapOf("code" to "speech.unavailable", "message" to "手机系统未提供语音识别服务，可点击下方切换「电脑端识别」"))
        }
        return@post
      }

      val recognizer = SpeechRecognizer.createSpeechRecognizer(context)
      speechRecognizer = recognizer
      utteranceStartMs = System.currentTimeMillis()
      recognizer.setRecognitionListener(object : RecognitionListener {
        override fun onReadyForSpeech(params: Bundle?) {}
        override fun onBeginningOfSpeech() {}
        override fun onRmsChanged(rmsdB: Float) {
          sendEvent("onLevel", mapOf("db" to rmsdB.toDouble(), "speaking" to true))
        }
        override fun onBufferReceived(buffer: ByteArray?) {}
        override fun onEndOfSpeech() {}
        override fun onError(error: Int) {
          if (!sessionRunning || activeAsrEngine != "system") return
          // ERROR_SPEECH_TIMEOUT(6) / ERROR_NO_MATCH(7)：未听清或静音超时，静默续听不打断通话
          if (error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT || error == SpeechRecognizer.ERROR_NO_MATCH) {
            if (isListeningActive) {
              mainHandler.postDelayed({
                if (sessionRunning && isListeningActive && activeAsrEngine == "system") {
                  startListeningInternal()
                }
              }, 180)
            }
            return
          }
          // 自动模式下遇到网络/服务端/客户端/语言不可用等硬错误，无缝降级到电脑端 ASR
          val canFallback = requestedAsrMode == "auto" && sessionBaseUrl.isNotEmpty() && sessionToken.isNotEmpty()
          if (canFallback) {
            activeAsrEngine = "server"
            emitAsrModeChange(
              fallback = true,
              detail = "系统语音识别异常（$error），已自动切换电脑端识别"
            )
            startListeningInternal()
            return
          }
          isListeningActive = false
          sendEvent(
            "onSessionError",
            mapOf("code" to "speech.$error", "message" to "系统语音识别中断（$error），可切换下方「电脑端识别」")
          )
        }
        override fun onResults(results: Bundle?) {
          if (!sessionRunning || activeAsrEngine != "system") return
          val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim() ?: ""
          if (text.isNotEmpty()) {
            isListeningActive = false
            val dur = (System.currentTimeMillis() - utteranceStartMs).coerceAtLeast(0)
            val handledByNative = nativeLoop.isActive
            if (handledByNative) {
              nativeLoop.handleUtteranceFinal(text)
            }
            sendEvent(
              "onUtteranceFinal",
              mapOf("text" to text, "durationMs" to dur.toDouble(), "handledByNative" to handledByNative)
            )
          } else if (isListeningActive) {
            mainHandler.postDelayed({
              if (sessionRunning && isListeningActive && activeAsrEngine == "system") {
                startListeningInternal()
              }
            }, 180)
          }
        }
        override fun onPartialResults(partialResults: Bundle?) {
          if (!sessionRunning || activeAsrEngine != "system") return
          val text = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim() ?: ""
          if (text.isNotEmpty()) {
            sendEvent("onPartialTranscript", mapOf("text" to text))
          }
        }
        override fun onEvent(eventType: Int, params: Bundle?) {}
      })
      val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        putExtra(RecognizerIntent.EXTRA_LANGUAGE, localeTag)
        putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
      }
      try {
        recognizer.startListening(intent)
        PopVoiceCallService.start(context, "正在聆听…", sessionArtist, sessionAppName, sessionArtworkUri)
      } catch (e: Exception) {
        if (requestedAsrMode == "auto" && sessionBaseUrl.isNotEmpty() && sessionToken.isNotEmpty()) {
          activeAsrEngine = "server"
          emitAsrModeChange(fallback = true, detail = "系统语音识别启动失败，已自动切换电脑端识别")
          startListeningInternal()
        } else {
          isListeningActive = false
          sendEvent("onSessionError", mapOf("code" to "speech.start", "message" to "系统语音启动失败：${e.message ?: "未知错误"}"))
        }
      }
    }
  }

  private fun playBase64Internal(
    context: Context,
    base64: String,
    format: String,
    promise: Promise?,
    onDone: ((Boolean) -> Unit)?
  ) {
    isListeningActive = false
    serverAsr.cancel()
    stopSpeakingInternal(cancelled = true)
    try {
      val bytes = Base64.decode(base64, Base64.DEFAULT)
      val ext = if (format.contains("wav")) "wav" else "mp3"
      val file = File(context.cacheDir, "pop-voice-${System.currentTimeMillis()}.$ext")
      file.writeBytes(bytes)
      val player = MediaPlayer()
      mediaPlayer = player
      activeSpeakPromise = promise
      player.setDataSource(file.absolutePath)
      player.setOnCompletionListener {
        file.delete()
        finishSpeak(cancelled = false)
        onDone?.invoke(false)
      }
      player.setOnErrorListener { _, _, _ ->
        file.delete()
        finishSpeak(cancelled = true)
        onDone?.invoke(true)
        true
      }
      player.prepare()
      PopVoiceCallService.start(context, "正在语音播报…", sessionArtist)
      sendEvent("onSpeakStart", mapOf("source" to "audio"))
      player.start()
    } catch (e: Exception) {
      sendEvent("onSessionError", mapOf("code" to "tts.play_failed", "message" to (e.message ?: "播放失败")))
      promise?.resolve(mapOf("cancelled" to true))
      onDone?.invoke(true)
    }
  }

  private fun playSystemTtsInternal(
    context: Context,
    text: String,
    rate: Double,
    language: String,
    promise: Promise?,
    onDone: ((Boolean) -> Unit)?
  ) {
    isListeningActive = false
    serverAsr.cancel()
    stopSpeakingInternal(cancelled = true)
    val utteranceId = "pop-tts-${System.currentTimeMillis()}"
    activeSpeakPromise = promise
    val runSpeak = { engine: TextToSpeech ->
      engine.language = Locale.forLanguageTag(language)
      engine.setSpeechRate((rate * 2.0).toFloat().coerceIn(0.5f, 2.0f))
      engine.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
        override fun onStart(id: String?) {
          sendEvent("onSpeakStart", mapOf("source" to "system"))
        }
        override fun onDone(id: String?) {
          finishSpeak(cancelled = false)
          onDone?.invoke(false)
        }
        @Deprecated("Deprecated in Java")
        override fun onError(id: String?) {
          finishSpeak(cancelled = true)
          onDone?.invoke(true)
        }
      })
      PopVoiceCallService.start(context, "正在语音播报…", sessionArtist)
      engine.speak(text, TextToSpeech.QUEUE_FLUSH, null, utteranceId)
    }
    val existing = tts
    if (existing != null) {
      runSpeak(existing)
    } else {
      tts = TextToSpeech(context) { status ->
        if (status == TextToSpeech.SUCCESS) {
          tts?.let(runSpeak)
        } else {
          finishSpeak(cancelled = true)
          onDone?.invoke(true)
        }
      }
    }
  }

  private fun stopSpeakingInternal(cancelled: Boolean) {
    mediaPlayer?.let {
      try {
        if (it.isPlaying) it.stop()
        it.release()
      } catch (_: Exception) {}
    }
    mediaPlayer = null
    tts?.stop()
    activeBlockingCancelled.set(cancelled)
    activeBlockingLatch?.countDown()
    finishSpeak(cancelled)
  }

  private fun finishSpeak(cancelled: Boolean) {
    val pending = activeSpeakPromise
    activeSpeakPromise = null
    if (pending != null) {
      sendEvent("onSpeakEnd", mapOf("cancelled" to cancelled))
      pending.resolve(mapOf("cancelled" to cancelled))
    }
  }
}
