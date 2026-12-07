import ExpoModulesCore
import Foundation
import UIKit

public final class PopVoiceCallModule: Module, PopVoiceCallEngineDelegate, PopVoiceCallNativeLoopDelegate {
  private let instanceLock = NSLock()
  private var _engine: PopVoiceCallEngine?
  private var _nativeLoop: PopVoiceCallNativeLoop?

  private var engine: PopVoiceCallEngine {
    instanceLock.lock()
    defer { instanceLock.unlock() }
    if let existing = _engine { return existing }
    let created = PopVoiceCallEngine()
    created.delegate = self
    _engine = created
    return created
  }

  private var nativeLoop: PopVoiceCallNativeLoop {
    instanceLock.lock()
    defer { instanceLock.unlock() }
    if let existing = _nativeLoop { return existing }
    let eng: PopVoiceCallEngine
    if let existingEngine = _engine {
      eng = existingEngine
    } else {
      let created = PopVoiceCallEngine()
      created.delegate = self
      _engine = created
      eng = created
    }
    let loop = PopVoiceCallNativeLoop(engine: eng)
    loop.delegate = self
    _nativeLoop = loop
    return loop
  }

  public func definition() -> ModuleDefinition {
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

    AsyncFunction("startSession") { (config: [String: Any]?, promise: Promise) in
      var opts = VoiceCallOptions()
      if let locale = config?["locale"] as? String, !locale.isEmpty { opts.locale = locale }
      if let silenceMs = config?["silenceMs"] as? Double { opts.silenceMs = max(600, min(6000, silenceMs)) }
      if let speechDb = config?["speechThresholdDb"] as? Double { opts.speechThresholdDb = Float(speechDb) }
      if let bargeDb = config?["bargeInThresholdDb"] as? Double { opts.bargeInThresholdDb = Float(bargeDb) }
      if let onDevice = config?["preferOnDevice"] as? Bool { opts.preferOnDevice = onDevice }
      if let appName = config?["appName"] as? String, !appName.isEmpty { opts.appName = appName }
      if let title = config?["title"] as? String, !title.isEmpty { opts.title = title }
      if let artist = config?["artist"] as? String, !artist.isEmpty { opts.artist = artist }
      if let artworkUri = config?["artworkUri"] as? String, !artworkUri.isEmpty { opts.artworkUri = artworkUri }

      // 若传入 baseUrl + token 且非纯听写模式，则启动纯 Swift 自治对话循环，避免锁屏后 RN JS 线程降频断流
      let dictationOnly = (config?["dictationOnly"] as? Bool) ?? false
      var loopConfig: NativeLoopConnectionConfig? = nil
      if !dictationOnly,
         let baseUrl = config?["baseUrl"] as? String, !baseUrl.isEmpty,
         let token = config?["token"] as? String, !token.isEmpty
      {
        let clientId = (config?["clientId"] as? String)?.isEmpty == false
          ? (config?["clientId"] as! String)
          : "ios-voice-\(UUID().uuidString.prefix(8))"
        loopConfig = NativeLoopConnectionConfig(
          baseUrl: baseUrl.hasSuffix("/") ? String(baseUrl.dropLast()) : baseUrl,
          token: token,
          clientId: clientId,
          engine: config?["engine"] as? String,
          conversationId: config?["conversationId"] as? String,
          autoLoop: (config?["autoLoop"] as? Bool) ?? true,
          ttsProvider: config?["ttsProvider"] as? String,
          ttsVoice: config?["ttsVoice"] as? String,
          ttsRate: config?["ttsRate"] as? Double
        )
      }

      if let speaker = config?["speakerEnabled"] as? Bool {
        self.engine.setSpeakerEnabled(speaker)
      }
      self.engine.startSession(options: opts) { result in
        switch result {
        case .success(let onDeviceSupported):
          if let loopConfig {
            self.nativeLoop.start(config: loopConfig)
          }
          promise.resolve([
            "ok": true,
            "onDeviceSupported": onDeviceSupported,
            "nativeLoopActive": loopConfig != nil,
          ])
        case .failure(let error):
          promise.reject("VOICE_SESSION_FAILED", error.localizedDescription)
        }
      }
    }

    AsyncFunction("stopSession") {
      self.nativeLoop.stop()
      self.engine.stopSession()
    }

    Function("updateNativeLoop") { (patch: [String: Any]?) in
      self.nativeLoop.updateConfig(
        engine: patch?["engine"] as? String,
        conversationId: patch?["conversationId"] as? String,
        autoLoop: patch?["autoLoop"] as? Bool,
        ttsProvider: patch?["ttsProvider"] as? String,
        ttsVoice: patch?["ttsVoice"] as? String,
        ttsRate: (patch?["ttsRate"] as? NSNumber)?.doubleValue
      )
    }

    AsyncFunction("startListening") {
      self.nativeLoop.cancelCurrentSpeech()
      self.engine.startListening()
    }

    AsyncFunction("stopListening") {
      self.engine.stopListening()
    }

    AsyncFunction("speakAudioBase64") { (base64: String, _format: String?, promise: Promise) in
      self.engine.speakAudioBase64(base64) { cancelled in
        promise.resolve(["cancelled": cancelled])
      }
    }

    AsyncFunction("speakSystemTts") { (text: String, rate: Double?, language: String?, promise: Promise) in
      self.engine.speakSystemTts(
        text,
        rate: Float(rate ?? 0.52),
        language: language ?? "zh-CN"
      ) { cancelled in
        promise.resolve(["cancelled": cancelled])
      }
    }

    AsyncFunction("stopSpeaking") {
      self.nativeLoop.cancelCurrentSpeech()
    }

    Function("setSpeakerEnabled") { (enabled: Bool) in
      self.engine.setSpeakerEnabled(enabled)
    }

    Function("setSensitivity") { (speechThresholdDb: Double, bargeInThresholdDb: Double) in
      self.engine.setSensitivity(
        speechThresholdDb: Float(speechThresholdDb),
        bargeInThresholdDb: Float(bargeInThresholdDb)
      )
    }

    Function("setArtwork") { (uri: String?) in
      self.engine.setArtwork(uri: uri)
    }

    Function("updateNowPlaying") { (title: String, subtitle: String?, isPlaying: Bool?) in
      self.engine.updateNowPlaying(
        title: title,
        subtitle: subtitle ?? "PopAgent",
        isPlaying: isPlaying ?? true
      )
    }

    Function("copyText") { (text: String) in
      DispatchQueue.main.async {
        UIPasteboard.general.string = text
      }
    }

    OnDestroy {
      self.nativeLoop.stop()
      self.engine.stopSession()
    }
  }

  // MARK: - PopVoiceCallEngineDelegate

  func voiceEngine(_ engine: PopVoiceCallEngine, didEmitLevel db: Float, speaking: Bool) {
    sendEvent("onLevel", ["db": Double(db), "speaking": speaking])
  }

  func voiceEngine(_ engine: PopVoiceCallEngine, didEmitPartial text: String) {
    sendEvent("onPartialTranscript", ["text": text])
  }

  func voiceEngine(_ engine: PopVoiceCallEngine, didEmitFinal text: String, durationMs: Double) {
    let handledByNative = nativeLoop.isActive
    if handledByNative {
      nativeLoop.handleNativeUtteranceFinal(text)
    }
    sendEvent("onUtteranceFinal", [
      "text": text,
      "durationMs": durationMs,
      "handledByNative": handledByNative,
    ])
  }

  func voiceEngine(_ engine: PopVoiceCallEngine, didDetectBargeIn db: Float) {
    nativeLoop.cancelCurrentSpeech()
    sendEvent("onBargeIn", ["db": Double(db)])
  }

  func voiceEngine(_ engine: PopVoiceCallEngine, didStartSpeaking source: String) {
    sendEvent("onSpeakStart", ["source": source])
  }

  func voiceEngine(_ engine: PopVoiceCallEngine, didFinishSpeaking cancelled: Bool) {
    sendEvent("onSpeakEnd", ["cancelled": cancelled])
  }

  func voiceEngine(_ engine: PopVoiceCallEngine, didReceiveRemoteAction action: String) {
    if action == "toggle" || action == "pause" || action == "play" {
      nativeLoop.cancelCurrentSpeech()
    }
    sendEvent("onRemoteControl", ["action": action])
  }

  func voiceEngine(_ engine: PopVoiceCallEngine, didFail code: String, message: String) {
    sendEvent("onSessionError", ["code": code, "message": message])
  }

  // MARK: - PopVoiceCallNativeLoopDelegate

  func nativeLoop(_ loop: PopVoiceCallNativeLoop, didUpdatePhase phase: String) {
    sendEvent("onPhaseChange", ["phase": phase])
  }

  func nativeLoop(_ loop: PopVoiceCallNativeLoop, didEmitSubtitle text: String, fullText: String?) {
    var payload: [String: Any] = ["text": text]
    if let fullText, !fullText.isEmpty {
      payload["fullText"] = fullText
    }
    sendEvent("onSubtitle", payload)
  }

  func nativeLoop(_ loop: PopVoiceCallNativeLoop, didReceiveApproval requestId: String, toolName: String, argsSummary: String) {
    sendEvent("onNativeApproval", [
      "requestId": requestId,
      "toolName": toolName,
      "argsSummary": argsSummary,
    ])
  }

  func nativeLoop(_ loop: PopVoiceCallNativeLoop, didFail code: String, message: String) {
    sendEvent("onSessionError", ["code": code, "message": message])
  }
}
