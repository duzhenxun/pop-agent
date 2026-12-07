package cn.xs25.popagent.voice

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.ArrayDeque
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.log10
import kotlin.math.sqrt

interface ServerAsrCallbacks {
  fun onLevel(db: Double, speaking: Boolean)
  fun onSpeechStarted()
  fun onTranscribing()
  fun onResult(text: String, durationMs: Long)
  fun onEmpty()
  fun onError(code: String, message: String)
}

/**
 * Android 原生 16kHz 单声道 PCM16 录音 + 本地能量 VAD 断句 + 电脑端 `/api/asr/transcribe` 识别器：
 *   - 脱离 Google / 厂商系统 SpeechRecognizer，在国内机型与模拟器上均可稳定中文转文字；
 *   - 内置 300ms 预缓冲（不吞首字）、硬件回声消除 / 降噪（设备支持时自动启用）、静音判句与手动「立刻发出去」。
 */
class AndroidServerAsrRecorder(private val callbacks: ServerAsrCallbacks) {
  companion object {
    private const val SAMPLE_RATE = 16000
    private const val FRAME_SAMPLES = 320 // 20ms @ 16kHz
    private const val FRAME_BYTES = FRAME_SAMPLES * 2
    private const val PREROLL_FRAMES = 15 // 300ms
    private const val MIN_SPEECH_BYTES = SAMPLE_RATE * 2 / 4 // 250ms
    private const val MAX_UTTERANCE_MS = 30_000L
  }

  private val httpClient = OkHttpClient.Builder()
    .connectTimeout(15, TimeUnit.SECONDS)
    .writeTimeout(20, TimeUnit.SECONDS)
    .readTimeout(35, TimeUnit.SECONDS)
    .build()

  private val executor = Executors.newCachedThreadPool()
  private val generation = AtomicInteger(0)
  private val flushRequested = AtomicBoolean(false)

  @Volatile private var activeCall: Call? = null
  @Volatile private var speechThresholdDb: Double = -24.0
  @Volatile private var silenceMs: Long = 1600L

  fun updateVad(speechThresholdDb: Double, silenceMs: Long) {
    this.speechThresholdDb = speechThresholdDb
    this.silenceMs = silenceMs.coerceIn(700L, 4000L)
  }

  fun start(baseUrl: String, token: String) {
    val gen = generation.incrementAndGet()
    flushRequested.set(false)
    activeCall?.cancel()
    activeCall = null

    val trimmedBase = baseUrl.trim().trimEnd('/')
    val trimmedToken = token.trim()
    if (trimmedBase.isEmpty() || trimmedToken.isEmpty()) {
      callbacks.onError("asr.config", "缺少主机地址或令牌，无法使用电脑端语音识别")
      return
    }

    executor.execute {
      recordAndTranscribe(gen, trimmedBase, trimmedToken)
    }
  }

  /** 用户点击「立刻发出去」时立即结束收音并把当前已录音频送去转写 */
  fun flushNow() {
    flushRequested.set(true)
  }

  /** 取消当前录音和正在进行的转写请求 */
  fun cancel() {
    generation.incrementAndGet()
    flushRequested.set(false)
    activeCall?.cancel()
    activeCall = null
  }

  @SuppressLint("MissingPermission")
  private fun createAudioRecord(): AudioRecord? {
    val minBuf = AudioRecord.getMinBufferSize(
      SAMPLE_RATE,
      AudioFormat.CHANNEL_IN_MONO,
      AudioFormat.ENCODING_PCM_16BIT
    )
    if (minBuf <= 0) return null
    val bufSize = maxOf(minBuf * 2, FRAME_BYTES * 8)
    val sources = intArrayOf(
      MediaRecorder.AudioSource.VOICE_COMMUNICATION,
      MediaRecorder.AudioSource.MIC
    )
    for (src in sources) {
      try {
        val rec = AudioRecord(
          src,
          SAMPLE_RATE,
          AudioFormat.CHANNEL_IN_MONO,
          AudioFormat.ENCODING_PCM_16BIT,
          bufSize
        )
        if (rec.state == AudioRecord.STATE_INITIALIZED) {
          return rec
        }
        rec.release()
      } catch (_: Exception) {
        // 尝试下一个音频源
      }
    }
    return null
  }

  private fun recordAndTranscribe(gen: Int, baseUrl: String, token: String) {
    val recorder = createAudioRecord()
    if (recorder == null) {
      if (generation.get() == gen) {
        callbacks.onError("asr.recorder", "无法初始化手机麦克风录音器")
      }
      return
    }

    var aec: AcousticEchoCanceler? = null
    var ns: NoiseSuppressor? = null
    try {
      if (AcousticEchoCanceler.isAvailable()) {
        aec = AcousticEchoCanceler.create(recorder.audioSessionId)?.apply { enabled = true }
      }
    } catch (_: Exception) {}
    try {
      if (NoiseSuppressor.isAvailable()) {
        ns = NoiseSuppressor.create(recorder.audioSessionId)?.apply { enabled = true }
      }
    } catch (_: Exception) {}

    val preRoll = ArrayDeque<ByteArray>(PREROLL_FRAMES + 2)
    val pcmOut = ByteArrayOutputStream(SAMPLE_RATE * 4)
    val shortBuf = ShortArray(FRAME_SAMPLES)
    val byteBuf = ByteArray(FRAME_BYTES)

    var voiceDetected = false
    var consecutiveActive = 0
    var speechStartMs = 0L
    var lastVoiceMs = 0L
    var lastLevelEmitMs = 0L

    try {
      recorder.startRecording()
      while (generation.get() == gen) {
        val read = recorder.read(shortBuf, 0, FRAME_SAMPLES)
        if (read <= 0) {
          Thread.sleep(10)
          continue
        }

        // 计算当前 20ms 帧的 RMS dBFS
        var sumSq = 0.0
        for (i in 0 until read) {
          val v = shortBuf[i].toDouble()
          sumSq += v * v
        }
        val rms = sqrt(sumSq / read.toDouble())
        val db = if (rms <= 1e-6) -96.0 else (20.0 * log10(rms / 32768.0)).coerceIn(-96.0, 0.0)

        // 转 little-endian PCM16 字节
        val bytesLen = read * 2
        ByteBuffer.wrap(byteBuf, 0, bytesLen)
          .order(ByteOrder.LITTLE_ENDIAN)
          .asShortBuffer()
          .put(shortBuf, 0, read)
        val frameCopy = byteBuf.copyOf(bytesLen)

        val now = System.currentTimeMillis()
        // Android 麦克风增益普遍略低于 iOS AVAudioEngine，留 6dB 灵敏度补偿
        val startThresh = (speechThresholdDb - 6.0).coerceIn(-48.0, -14.0)
        val keepThresh = startThresh - 4.0
        val isLoud = if (voiceDetected) db >= keepThresh else db >= startThresh

        if (now - lastLevelEmitMs >= 65L) {
          lastLevelEmitMs = now
          callbacks.onLevel(db, voiceDetected && isLoud)
        }

        if (!voiceDetected) {
          if (preRoll.size >= PREROLL_FRAMES) preRoll.removeFirst()
          preRoll.addLast(frameCopy)

          if (isLoud) {
            consecutiveActive += 1
            if (consecutiveActive >= 2) {
              voiceDetected = true
              speechStartMs = now
              lastVoiceMs = now
              while (preRoll.isNotEmpty()) {
                pcmOut.write(preRoll.removeFirst())
              }
              callbacks.onSpeechStarted()
            }
          } else {
            consecutiveActive = 0
          }

          // 若尚未开口但用户点了「立刻发出去」，把当前预缓冲（如有）忽略并结束本次
          if (flushRequested.get()) {
            break
          }
        } else {
          pcmOut.write(frameCopy)
          if (isLoud) {
            lastVoiceMs = now
          }
          val silentFor = now - lastVoiceMs
          val spokenFor = now - speechStartMs
          if (flushRequested.get() || silentFor >= silenceMs || spokenFor >= MAX_UTTERANCE_MS) {
            break
          }
        }
      }
    } catch (e: Exception) {
      if (generation.get() == gen) {
        callbacks.onError("asr.record", "录音采集异常：${e.message ?: "未知错误"}")
      }
      return
    } finally {
      try {
        recorder.stop()
      } catch (_: Exception) {}
      try {
        aec?.release()
      } catch (_: Exception) {}
      try {
        ns?.release()
      } catch (_: Exception) {}
      try {
        recorder.release()
      } catch (_: Exception) {}
    }

    if (generation.get() != gen) return

    val audioBytes = pcmOut.toByteArray()
    val durationMs = if (speechStartMs > 0L) (System.currentTimeMillis() - speechStartMs).coerceAtLeast(0L) else 0L
    if (!voiceDetected || audioBytes.size < MIN_SPEECH_BYTES) {
      callbacks.onEmpty()
      return
    }

    callbacks.onTranscribing()
    uploadForTranscribe(gen, baseUrl, token, audioBytes, durationMs)
  }

  private fun uploadForTranscribe(
    gen: Int,
    baseUrl: String,
    token: String,
    pcmBytes: ByteArray,
    durationMs: Long
  ) {
    val req = Request.Builder()
      .url("$baseUrl/api/asr/transcribe")
      .addHeader("Authorization", "Bearer $token")
      .addHeader("Content-Type", "application/octet-stream")
      .post(pcmBytes.toRequestBody("application/octet-stream".toMediaType()))
      .build()

    val call = httpClient.newCall(req)
    activeCall = call
    try {
      call.execute().use { resp ->
        if (generation.get() != gen) return
        val raw = resp.body?.string().orEmpty()
        if (!resp.isSuccessful) {
          val msg = try {
            val obj = JSONObject(raw)
            obj.optString("error").takeIf { it.isNotBlank() }
              ?: obj.optString("message").takeIf { it.isNotBlank() }
              ?: "电脑端语音识别未就绪（HTTP ${resp.code}）"
          } catch (_: Exception) {
            "电脑端语音识别失败（HTTP ${resp.code}）"
          }
          callbacks.onError("asr.server.${resp.code}", msg)
          return
        }
        val text = try {
          JSONObject(raw).optString("text").trim()
        } catch (_: Exception) {
          ""
        }
        if (text.isNotEmpty()) {
          callbacks.onResult(text, durationMs)
        } else {
          callbacks.onEmpty()
        }
      }
    } catch (e: Exception) {
      if (generation.get() != gen || call.isCanceled()) return
      callbacks.onError("asr.network", "电脑端语音识别请求失败：${e.message ?: "网络异常"}")
    } finally {
      if (activeCall === call) activeCall = null
    }
  }
}
