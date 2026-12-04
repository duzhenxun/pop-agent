package cn.xs25.popagent.voice

import android.content.Context
import android.content.Intent
import android.media.AudioManager
import android.media.MediaPlayer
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
  private var activeSpeakPromise: Promise? = null
  private var activeBlockingLatch: CountDownLatch? = null
  private val activeBlockingCancelled = AtomicBoolean(false)
  private var utteranceStartMs: Long = 0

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
      "onSessionError"
    )

    AsyncFunction("startSession") { config: Map<String, Any?>?, promise: Promise ->
      val context = appContext.reactContext ?: run {
        promise.reject("NO_CONTEXT", "React context unavailable", null)
        return@AsyncFunction
      }
      localeTag = (config?.get("locale") as? String)?.takeIf { it.isNotBlank() } ?: "zh-CN"
      sessionAppName = (config?.get("appName") as? String)?.takeIf { it.isNotBlank() } ?: "PopAgent"
      sessionTitle = (config?.get("title") as? String)?.takeIf { it.isNotBlank() } ?: "PopAgent 语音通话"
      sessionArtist = (config?.get("artist") as? String)?.takeIf { it.isNotBlank() } ?: "PopAgent"
      sessionArtworkUri = (config?.get("artworkUri") as? String)?.takeIf { it.isNotBlank() }

      val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
      audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
      @Suppress("DEPRECATION")
      audioManager.isSpeakerphoneOn = true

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
      var nativeLoopActive = false
      if (baseUrl.isNotEmpty() && token.isNotEmpty()) {
        val clientId = (config?.get("clientId") as? String)?.takeIf { it.isNotBlank() }
          ?: "android-voice-${UUID.randomUUID().toString().take(8)}"
        nativeLoop.start(
          AndroidLoopConfig(
            baseUrl = baseUrl.trimEnd('/'),
            token = token,
            clientId = clientId,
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
          "onDeviceSupported" to SpeechRecognizer.isRecognitionAvailable(context),
          "nativeLoopActive" to nativeLoopActive
        )
      )
    }

    AsyncFunction("stopSession") {
      val context = appContext.reactContext ?: return@AsyncFunction
      stopSessionInternal(context)
    }

    Function("updateNativeLoop") { patch: Map<String, Any?>? ->
      nativeLoop.updateConfig(
        conversationId = patch?.get("conversationId") as? String,
        autoLoop = patch?.get("autoLoop") as? Boolean
      )
    }

    AsyncFunction("startListening") {
      nativeLoop.cancelCurrentSpeech()
      startListeningInternal()
    }

    AsyncFunction("stopListening") {
      mainHandler.post {
        speechRecognizer?.stopListening()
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
      val context = appContext.reactContext ?: return@Function
      val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return@Function
      @Suppress("DEPRECATION")
      audioManager.isSpeakerphoneOn = enabled
    }

    Function("setArtwork") { uri: String? ->
      sessionArtworkUri = uri?.takeIf { it.isNotBlank() }
      val context = appContext.reactContext ?: return@Function
      PopVoiceCallService.start(context, sessionTitle, sessionArtist, sessionAppName, sessionArtworkUri)
    }

    Function("updateNowPlaying") { title: String, subtitle: String?, _isPlaying: Boolean? ->
      val context = appContext.reactContext ?: return@Function
      PopVoiceCallService.start(context, title, subtitle ?: sessionArtist, sessionAppName, sessionArtworkUri)
    }

    OnDestroy {
      appContext.reactContext?.let { stopSessionInternal(it) }
      tts?.shutdown()
      tts = null
    }
  }

  private fun stopSessionInternal(context: Context) {
    PopVoiceCallService.onNotificationAction = null
    nativeLoop.stop()
    stopSpeakingInternal(cancelled = true)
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
    mainHandler.post {
      speechRecognizer?.destroy()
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
          sendEvent("onSessionError", mapOf("code" to "speech.$error", "message" to "语音识别中断（$error）"))
        }
        override fun onResults(results: Bundle?) {
          val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim() ?: ""
          if (text.isNotEmpty()) {
            val dur = (System.currentTimeMillis() - utteranceStartMs).coerceAtLeast(0)
            val handledByNative = nativeLoop.isActive
            if (handledByNative) {
              nativeLoop.handleUtteranceFinal(text)
            }
            sendEvent(
              "onUtteranceFinal",
              mapOf("text" to text, "durationMs" to dur.toDouble(), "handledByNative" to handledByNative)
            )
          }
        }
        override fun onPartialResults(partialResults: Bundle?) {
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
      recognizer.startListening(intent)
      PopVoiceCallService.start(context, "正在聆听…", sessionArtist)
    }
  }

  private fun playBase64Internal(
    context: Context,
    base64: String,
    format: String,
    promise: Promise?,
    onDone: ((Boolean) -> Unit)?
  ) {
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
