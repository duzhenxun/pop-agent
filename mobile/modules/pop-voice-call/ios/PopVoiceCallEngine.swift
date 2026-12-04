import AVFoundation
import Foundation
import MediaPlayer
import Speech
import UIKit

struct VoiceCallOptions {
  var locale: String = "zh-CN"
  var silenceMs: Double = 1800
  var speechThresholdDb: Float = -34
  var bargeInThresholdDb: Float = -24
  var preferOnDevice: Bool = true
  var appName: String = "PopAgent"
  var title: String = "PopAgent 语音通话"
  var artist: String = "PopAgent"
  var artworkUri: String? = nil
}

protocol PopVoiceCallEngineDelegate: AnyObject {
  func voiceEngine(_ engine: PopVoiceCallEngine, didEmitLevel db: Float, speaking: Bool)
  func voiceEngine(_ engine: PopVoiceCallEngine, didEmitPartial text: String)
  func voiceEngine(_ engine: PopVoiceCallEngine, didEmitFinal text: String, durationMs: Double)
  func voiceEngine(_ engine: PopVoiceCallEngine, didDetectBargeIn db: Float)
  func voiceEngine(_ engine: PopVoiceCallEngine, didStartSpeaking source: String)
  func voiceEngine(_ engine: PopVoiceCallEngine, didFinishSpeaking cancelled: Bool)
  func voiceEngine(_ engine: PopVoiceCallEngine, didReceiveRemoteAction action: String)
  func voiceEngine(_ engine: PopVoiceCallEngine, didFail code: String, message: String)
}

/// iOS 锁屏全双工语音核心：
/// - 在 Swift 原生层维持 `AVAudioSession(.playAndRecord, mode: .voiceChat)`（硬件 AEC 回声消除），
///   配合 `UIBackgroundModes: ["audio"]` 在熄屏后持续监听与播报；
/// - RMS VAD 与静音判句、播报中人声打断全部在原生音频回调中执行，不依赖锁屏后可能降频的 JS 定时器；
/// - 同步注册 `MPNowPlayingInfoCenter` 与 `MPRemoteCommandCenter`，支持锁屏卡片状态与 AirPods 捏柄操控。
final class PopVoiceCallEngine: NSObject, AVAudioPlayerDelegate, AVSpeechSynthesizerDelegate {
  weak var delegate: PopVoiceCallEngineDelegate?

  private let stateQueue = DispatchQueue(label: "cn.xs25.popagent.voice.state")
  private var options = VoiceCallOptions()

  private var sessionActive = false
  private var isListening = false
  private var isSpeaking = false
  private var preferSpeaker = true

  private let audioEngine = AVAudioEngine()
  private var tapInstalled = false

  private var speechRecognizer: SFSpeechRecognizer?
  private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
  private var recognitionTask: SFSpeechRecognitionTask?

  private var audioPlayer: AVAudioPlayer?
  private let speechSynthesizer = AVSpeechSynthesizer()
  private var speakCompletion: ((Bool) -> Void)?

  // VAD 与打断检测状态（在 stateQueue 中访问）
  private var speechDetected = false
  private var voiceGateOpen = false
  private var voiceGateCandidateAt: TimeInterval = 0
  private var activeSpeechDuration: TimeInterval = 0
  private var preRollBuffers: [AVAudioPCMBuffer] = []
  private var speechStartedAt: TimeInterval = 0
  private var lastVoiceAt: TimeInterval = 0
  private var lastLevelEmitAt: TimeInterval = 0
  private var bargeInStartedAt: TimeInterval = 0
  private var bargeInMissFrames: Int = 0
  private var speakingStartedAt: TimeInterval = 0
  private var speakingEchoFloorDb: Float = -46
  private var latestTranscript: String = ""
  private var silenceTimer: DispatchSourceTimer?

  private var remoteCommandsInstalled = false
  private var interruptionObserver: NSObjectProtocol?
  private var routeChangeObserver: NSObjectProtocol?

  // 锁屏 Now Playing 图标缓存与最近状态（支持 App Logo 与用户自定义头像）
  private var cachedArtwork: MPMediaItemArtwork?
  private var cachedArtworkKey: String = ""
  private var lastNowPlayingTitle: String = "PopAgent 语音通话"
  private var lastNowPlayingSubtitle: String = "PopAgent"
  private var lastNowPlayingIsPlaying: Bool = true

  override init() {
    super.init()
    speechSynthesizer.delegate = self
  }

  deinit {
    // 严禁在 deinit 里调用会捕获 `[weak self]` 的异步闭包的 stopSession()，
    // 否则 ObjC 运行时会因对正在销毁的对象新建 weak 引用直接 SIGABRT。
    sessionActive = false
    isListening = false
    silenceTimer?.cancel()
    silenceTimer = nil
    teardownRecognition(cancelTask: true)
    stopSpeakingInternal(cancelled: true)
    stopAudioEngine()
    removeRemoteCommands()
    removeObservers()
  }

  nonisolated func startSession(options: VoiceCallOptions, completion: @escaping (Result<Bool, Error>) -> Void) {
    requestPermissions { [weak self] permResult in
      guard let self else { return }
      switch permResult {
      case .failure(let error):
        completion(.failure(error))
      case .success:
        self.stateQueue.async {
          self.options = options
          do {
            try self.configureAudioSession()
            self.speechRecognizer = SFSpeechRecognizer(locale: Locale(identifier: options.locale))
            let onDevice = self.speechRecognizer?.supportsOnDeviceRecognition ?? false
            self.installObservers()
            self.installRemoteCommands()
            self.startAudioEngineIfNeeded()
            self.sessionActive = true
            self.loadArtworkAsyncIfNeeded(uri: options.artworkUri)
            self.updateNowPlaying(title: options.title, subtitle: options.artist, isPlaying: true)
            completion(.success(onDevice))
          } catch {
            completion(.failure(error))
          }
        }
      }
    }
  }

  nonisolated func stopSession() {
    stateQueue.async { [weak self] in
      guard let self else { return }
      self.sessionActive = false
      self.isListening = false
      self.cancelSilenceTimer()
      self.teardownRecognition(cancelTask: true)
      self.stopSpeakingInternal(cancelled: true)
      self.stopAudioEngine()
      self.removeRemoteCommands()
      self.removeObservers()
      DispatchQueue.main.async {
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
      }
      try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
    }
  }

  nonisolated func startListening() {
    stateQueue.async { [weak self] in
      guard let self, self.sessionActive else { return }
      self.stopSpeakingInternal(cancelled: true)
      self.beginUtteranceRecognition()
      self.updateNowPlaying(title: "正在聆听…", subtitle: self.options.artist, isPlaying: true)
    }
  }

  nonisolated func stopListening() {
    stateQueue.async { [weak self] in
      guard let self else { return }
      self.finalizeCurrentUtterance(emitIfPresent: true, bypassNoiseFilter: true)
    }
  }

  nonisolated func speakAudioBase64(_ base64: String, completion: @escaping (Bool) -> Void) {
    guard let data = Data(base64Encoded: base64), !data.isEmpty else {
      completion(true)
      return
    }
    speakAudioData(data, isContinuation: false, completion: completion)
  }

  /// 直接播放二进制音频（支持多句流式连播：`isContinuation == true` 时不重置打断校准窗口，打断零盲区）
  nonisolated func speakAudioData(_ data: Data, isContinuation: Bool = false, completion: @escaping (Bool) -> Void) {
    stateQueue.async { [weak self] in
      guard let self else {
        completion(true)
        return
      }
      guard !data.isEmpty else {
        completion(true)
        return
      }
      self.stopSpeakingInternal(cancelled: true)
      // 播报时暂停当前识别请求但保持 AVAudioEngine 运行，以便实时监测人声打断（barge-in）
      self.isListening = false
      self.cancelSilenceTimer()
      self.teardownRecognition(cancelTask: true)

      do {
        self.applyPreferredOutputRoute(AVAudioSession.sharedInstance())
        let player = try AVAudioPlayer(data: data)
        player.delegate = self
        player.volume = 1.0
        player.prepareToPlay()
        self.audioPlayer = player
        self.speakCompletion = completion
        self.isSpeaking = true
        if !isContinuation {
          self.speakingStartedAt = Date().timeIntervalSince1970
          self.speakingEchoFloorDb = -46
        }
        self.bargeInStartedAt = 0
        self.bargeInMissFrames = 0
        self.startAudioEngineIfNeeded()
        self.updateNowPlaying(title: "正在语音播报…", subtitle: self.options.artist, isPlaying: true)
        self.delegate?.voiceEngine(self, didStartSpeaking: "audio")
        if !player.play() {
          self.finishSpeaking(cancelled: true)
        }
      } catch {
        self.delegate?.voiceEngine(self, didFail: "tts.play_failed", message: error.localizedDescription)
        completion(true)
      }
    }
  }

  nonisolated func speakSystemTts(_ text: String, rate: Float, language: String, completion: @escaping (Bool) -> Void) {
    stateQueue.async { [weak self] in
      guard let self else {
        completion(true)
        return
      }
      let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else {
        completion(true)
        return
      }
      self.stopSpeakingInternal(cancelled: true)
      self.isListening = false
      self.cancelSilenceTimer()
      self.teardownRecognition(cancelTask: true)

      self.applyPreferredOutputRoute(AVAudioSession.sharedInstance())
      let utterance = AVSpeechUtterance(string: trimmed)
      utterance.voice = AVSpeechSynthesisVoice(language: language)
      utterance.volume = 1.0
      utterance.rate = max(AVSpeechUtteranceMinimumSpeechRate, min(AVSpeechUtteranceMaximumSpeechRate, rate))
      self.speakCompletion = completion
      self.isSpeaking = true
      self.speakingStartedAt = Date().timeIntervalSince1970
      self.speakingEchoFloorDb = -50
      self.bargeInStartedAt = 0
      self.startAudioEngineIfNeeded()
      self.updateNowPlaying(title: "正在语音播报…", subtitle: self.options.artist, isPlaying: true)
      self.delegate?.voiceEngine(self, didStartSpeaking: "system")
      DispatchQueue.main.async {
        self.speechSynthesizer.speak(utterance)
      }
    }
  }

  nonisolated func stopSpeaking() {
    stateQueue.async { [weak self] in
      self?.stopSpeakingInternal(cancelled: true)
    }
  }

  /// 运行中实时切换「外放扬声器 / 私密听筒」（连着蓝牙或有线耳机时保持耳机优先）
  nonisolated func setSpeakerEnabled(_ enabled: Bool) {
    stateQueue.async { [weak self] in
      guard let self else { return }
      self.preferSpeaker = enabled
      guard self.sessionActive else { return }
      self.applyPreferredOutputRoute(AVAudioSession.sharedInstance())
    }
  }

  /// 运行中实时调整拾音与打断灵敏度（低/中/高三档），无需重启会话
  nonisolated func setSensitivity(speechThresholdDb: Float, bargeInThresholdDb: Float) {
    stateQueue.async { [weak self] in
      guard let self else { return }
      self.options.speechThresholdDb = max(-45.0, min(-10.0, speechThresholdDb))
      self.options.bargeInThresholdDb = max(-40.0, min(-8.0, bargeInThresholdDb))
    }
  }

  /// 更新锁屏媒体卡片封面（支持本地文件、远端资源 URL，空则回退项目 App Logo）
  nonisolated func setArtwork(uri: String?) {
    stateQueue.async { [weak self] in
      guard let self else { return }
      self.options.artworkUri = uri
      self.loadArtworkAsyncIfNeeded(uri: uri)
    }
  }

  nonisolated func updateNowPlaying(title: String, subtitle: String, isPlaying: Bool) {
    stateQueue.async { [weak self] in
      guard let self else { return }
      self.lastNowPlayingTitle = title
      self.lastNowPlayingSubtitle = subtitle
      self.lastNowPlayingIsPlaying = isPlaying
      let appName = self.resolvedAppName()
      let artistDisplay = (subtitle.isEmpty || subtitle == appName)
        ? appName
        : "\(appName) · \(subtitle)"
      let artwork = self.cachedArtwork ?? self.buildDefaultArtwork()
      if self.cachedArtwork == nil {
        self.cachedArtwork = artwork
      }
      DispatchQueue.main.async {
        var info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
        info[MPMediaItemPropertyTitle] = title
        info[MPMediaItemPropertyArtist] = artistDisplay
        info[MPMediaItemPropertyAlbumTitle] = appName
        info[MPMediaItemPropertyArtwork] = artwork
        info[MPNowPlayingInfoPropertyIsLiveStream] = true
        info[MPNowPlayingInfoPropertyMediaType] = MPNowPlayingInfoMediaType.audio.rawValue
        info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = 0
        info[MPMediaItemPropertyPlaybackDuration] = 0
        info[MPNowPlayingInfoPropertyPlaybackRate] = isPlaying ? 1.0 : 0.0
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        if #available(iOS 13.0, *) {
          MPNowPlayingInfoCenter.default().playbackState = isPlaying ? .playing : .paused
        }
      }
    }
  }

  private func resolvedAppName() -> String {
    if !options.appName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return options.appName
    }
    if let display = Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String, !display.isEmpty {
      return display
    }
    if let name = Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String, !name.isEmpty {
      return name
    }
    return "PopAgent"
  }

  private func makeArtwork(from image: UIImage) -> MPMediaItemArtwork {
    let targetSize = CGSize(width: 512, height: 512)
    let renderer = UIGraphicsImageRenderer(size: targetSize)
    let square = renderer.image { _ in
      let scale = max(targetSize.width / max(image.size.width, 1), targetSize.height / max(image.size.height, 1))
      let w = image.size.width * scale
      let h = image.size.height * scale
      let rect = CGRect(x: (targetSize.width - w) / 2, y: (targetSize.height - h) / 2, width: w, height: h)
      image.draw(in: rect)
    }
    return MPMediaItemArtwork(boundsSize: targetSize) { _ in square }
  }

  private func buildDefaultArtwork() -> MPMediaItemArtwork {
    // 1. 优先从 iOS Bundle 读 AppIcon（支持 CFBundleIcons 与 Asset Catalog）
    if let icons = Bundle.main.infoDictionary?["CFBundleIcons"] as? [String: Any],
       let primary = icons["CFBundlePrimaryIcon"] as? [String: Any],
       let files = primary["CFBundleIconFiles"] as? [String],
       let last = files.last,
       let img = UIImage(named: last)
    {
      return makeArtwork(from: img)
    }
    for candidate in ["AppIcon", "AppIcon60x60", "AppIcon76x76", "SplashScreenLogo"] {
      if let img = UIImage(named: candidate) {
        return makeArtwork(from: img)
      }
    }
    // 2. 兜底绘制与项目 Logo 一致的深蓝 Po 图标，确保锁屏永不出现灰色空音符
    let size = CGSize(width: 512, height: 512)
    let renderer = UIGraphicsImageRenderer(size: size)
    let fallback = renderer.image { ctx in
      UIColor(red: 11/255, green: 17/255, blue: 32/255, alpha: 1).setFill()
      ctx.fill(CGRect(origin: .zero, size: size))
      let attrs: [NSAttributedString.Key: Any] = [
        .font: UIFont.systemFont(ofSize: 220, weight: .bold),
        .foregroundColor: UIColor.white,
      ]
      let str = "Po" as NSString
      let textSize = str.size(withAttributes: attrs)
      let origin = CGPoint(x: (size.width - textSize.width) / 2, y: (size.height - textSize.height) / 2)
      str.draw(at: origin, withAttributes: attrs)
    }
    return MPMediaItemArtwork(boundsSize: size) { _ in fallback }
  }

  private func loadArtworkAsyncIfNeeded(uri: String?) {
    let trimmed = uri?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if trimmed.isEmpty {
      cachedArtworkKey = "__default__"
      cachedArtwork = buildDefaultArtwork()
      if sessionActive {
        updateNowPlaying(title: lastNowPlayingTitle, subtitle: lastNowPlayingSubtitle, isPlaying: lastNowPlayingIsPlaying)
      }
      return
    }
    if trimmed == cachedArtworkKey, cachedArtwork != nil {
      return
    }
    cachedArtworkKey = trimmed

    // 本地 file:// 或绝对路径
    let localPath: String? = if trimmed.hasPrefix("file://") {
      URL(string: trimmed)?.path
    } else if trimmed.hasPrefix("/") {
      trimmed
    } else {
      nil
    }
    if let localPath, let img = UIImage(contentsOfFile: localPath) {
      cachedArtwork = makeArtwork(from: img)
      if sessionActive {
        updateNowPlaying(title: lastNowPlayingTitle, subtitle: lastNowPlayingSubtitle, isPlaying: lastNowPlayingIsPlaying)
      }
      return
    }

    // 远端 http(s):// 资源（如 Metro 开发模式下的 require("../../assets/icon.png")）
    if let remoteUrl = URL(string: trimmed),
       remoteUrl.scheme == "http" || remoteUrl.scheme == "https"
    {
      URLSession.shared.dataTask(with: remoteUrl) { [weak self] data, _, _ in
        guard let self, let data, let img = UIImage(data: data) else { return }
        self.stateQueue.async {
          guard self.cachedArtworkKey == trimmed else { return }
          self.cachedArtwork = self.makeArtwork(from: img)
          if self.sessionActive {
            self.updateNowPlaying(
              title: self.lastNowPlayingTitle,
              subtitle: self.lastNowPlayingSubtitle,
              isPlaying: self.lastNowPlayingIsPlaying
            )
          }
        }
      }.resume()
      return
    }

    cachedArtwork = buildDefaultArtwork()
  }

  // MARK: - 权限与音频会话

  private nonisolated func requestPermissions(completion: @escaping (Result<Void, Error>) -> Void) {
    let session = AVAudioSession.sharedInstance()
    session.requestRecordPermission { micGranted in
      guard micGranted else {
        completion(.failure(NSError(domain: "PopVoiceCall", code: 1, userInfo: [
          NSLocalizedDescriptionKey: "未授予麦克风权限，请在系统设置中开启",
        ])))
        return
      }
      SFSpeechRecognizer.requestAuthorization { status in
        if status == .authorized {
          completion(.success(()))
        } else {
          completion(.failure(NSError(domain: "PopVoiceCall", code: 2, userInfo: [
            NSLocalizedDescriptionKey: "未授予语音识别权限，请在系统设置中开启",
          ])))
        }
      }
    }
  }

  private func configureAudioSession() throws {
    let session = AVAudioSession.sharedInstance()
    // .videoChat 同样开启硬件级 AEC 回声消除，同时走满音量外放扬声器（避免 .voiceChat 强行切到小音量听筒）
    #if compiler(>=6.2)
    let btOption: AVAudioSession.CategoryOptions = .allowBluetoothHFP
    #else
    let btOption: AVAudioSession.CategoryOptions = .allowBluetooth
    #endif
    try session.setCategory(
      .playAndRecord,
      mode: .videoChat,
      options: [.defaultToSpeaker, btOption, .allowBluetoothA2DP]
    )
    try session.setPreferredSampleRate(16000)
    try session.setPreferredIOBufferDuration(0.02)
    try session.setActive(true, options: [])
    applyPreferredOutputRoute(session)
  }

  private func hasExternalAudioOutput(_ session: AVAudioSession) -> Bool {
    session.currentRoute.outputs.contains { port in
      port.portType == .bluetoothHFP ||
      port.portType == .bluetoothA2DP ||
      port.portType == .bluetoothLE ||
      port.portType == .headphones ||
      port.portType == .usbAudio ||
      port.portType == .carAudio
    }
  }

  private func applyPreferredOutputRoute(_ session: AVAudioSession) {
    if hasExternalAudioOutput(session) {
      try? session.overrideOutputAudioPort(.none)
      return
    }
    if preferSpeaker {
      try? session.setMode(.videoChat)
      try? session.overrideOutputAudioPort(.speaker)
    } else {
      try? session.setMode(.voiceChat)
      try? session.overrideOutputAudioPort(.none)
    }
  }

  private func startAudioEngineIfNeeded() {
    let inputNode = audioEngine.inputNode
    if !audioEngine.isRunning && !tapInstalled {
      // 启用苹果硬件 VoiceProcessingIO（实时 AEC 回声消除 + 降噪），确保外放播报时麦克风能干净分离用户开口声音
      if #available(iOS 13.0, *) {
        try? inputNode.setVoiceProcessingEnabled(true)
      }
    }
    let format = inputNode.outputFormat(forBus: 0)
    guard format.sampleRate > 0 && format.channelCount > 0 else { return }
    if !tapInstalled {
      inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
        self?.handleAudioBuffer(buffer)
      }
      tapInstalled = true
    }
    if !audioEngine.isRunning {
      audioEngine.prepare()
      do {
        try audioEngine.start()
      } catch {
        delegate?.voiceEngine(self, didFail: "audio.engine_start", message: error.localizedDescription)
      }
    }
  }

  private func stopAudioEngine() {
    if tapInstalled {
      audioEngine.inputNode.removeTap(onBus: 0)
      tapInstalled = false
    }
    if audioEngine.isRunning {
      audioEngine.stop()
    }
  }

  // MARK: - 实时音频缓冲、RMS VAD 与打断

  private func handleAudioBuffer(_ buffer: AVAudioPCMBuffer) {
    let db = Self.computeRmsDb(buffer: buffer)
    let now = Date().timeIntervalSince1970
    let sampleRate = buffer.format.sampleRate
    let bufferDuration = sampleRate > 0 ? Double(buffer.frameLength) / sampleRate : 0.02
    let copiedBuffer = Self.copyBuffer(buffer)

    stateQueue.async { [weak self] in
      guard let self, self.sessionActive else { return }

      // 节流上报音量给前端做光球动画（每 120ms 一次）
      if now - self.lastLevelEmitAt >= 0.12 {
        self.lastLevelEmitAt = now
        self.delegate?.voiceEngine(self, didEmitLevel: db, speaking: self.isListening && self.voiceGateOpen)
      }

      // 1. 播报中检测到持续人声 -> 原生秒停播报并自动切聆听（对标豆包全自动打断）
      //    播报期间持续保留约 200ms 预录缓冲，打断触发瞬间直接喂给识别器，不吞开口首字
      if self.isSpeaking {
        if let copiedBuffer {
          self.preRollBuffers.append(copiedBuffer)
          if self.preRollBuffers.count > 10 {
            self.preRollBuffers.removeFirst(self.preRollBuffers.count - 10)
          }
        }
        let elapsed = now - self.speakingStartedAt
        if elapsed < 0.20 {
          // 仅用平滑均值估算 AEC 残余底噪，上限封在 -32dB 避免扬声器瞬时尖峰把打断门槛抬死
          self.speakingEchoFloorDb = self.speakingEchoFloorDb * 0.75 + min(db, -32.0) * 0.25
          self.bargeInStartedAt = 0
          self.bargeInMissFrames = 0
          return
        }
        let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
        let isHeadphones = outputs.contains { port in
          port.portType == .bluetoothHFP ||
          port.portType == .bluetoothA2DP ||
          port.portType == .bluetoothLE ||
          port.portType == .headphones ||
          port.portType == .usbAudio
        }
        let isLowEchoRoute = isHeadphones || !self.preferSpeaker
        let baseBarge = self.options.bargeInThresholdDb
        let adaptiveThreshold = isLowEchoRoute
          ? max(baseBarge - 2.0, self.speakingEchoFloorDb + 5.0)
          : max(baseBarge, self.speakingEchoFloorDb + 6.0)
        let holdSec: TimeInterval = isLowEchoRoute ? 0.12 : 0.15
        if db >= adaptiveThreshold {
          self.bargeInMissFrames = 0
          if self.bargeInStartedAt == 0 {
            self.bargeInStartedAt = now
          } else if now - self.bargeInStartedAt >= holdSec {
            let savedPreRoll = self.preRollBuffers
            self.bargeInStartedAt = 0
            self.bargeInMissFrames = 0
            self.stopSpeakingInternal(cancelled: true)
            self.delegate?.voiceEngine(self, didDetectBargeIn: db)
            self.delegate?.voiceEngine(self, didEmitPartial: "")
            self.beginUtteranceRecognition(preOpenedWith: savedPreRoll)
          }
        } else {
          // 允许音节间 2 帧（~40ms）短促回落不立即清零，显著提升正常说话打断成功率
          self.bargeInMissFrames += 1
          if self.bargeInMissFrames > 2 {
            self.bargeInStartedAt = 0
            self.speakingEchoFloorDb = self.speakingEchoFloorDb * 0.92 + min(db, -32.0) * 0.08
          }
        }
        return
      }

      // 2. 聆听态：声控门限 + 250ms 预录环形缓冲（未超过持续开口阈值绝不向 ASR 灌背景音）
      guard self.isListening else { return }

      if !self.voiceGateOpen {
        if let copiedBuffer {
          self.preRollBuffers.append(copiedBuffer)
          if self.preRollBuffers.count > 6 {
            self.preRollBuffers.removeFirst(self.preRollBuffers.count - 6)
          }
        }
        if db >= self.options.speechThresholdDb {
          if self.voiceGateCandidateAt == 0 {
            self.voiceGateCandidateAt = now
          } else if now - self.voiceGateCandidateAt >= 0.16 {
            // 持续 160ms 超过人声门槛：正式打开声控门限，并把预录前 250ms 补送进识别器，避免吞首字
            self.voiceGateOpen = true
            self.speechDetected = true
            self.speechStartedAt = self.voiceGateCandidateAt
            self.lastVoiceAt = now
            self.activeSpeechDuration = now - self.voiceGateCandidateAt
            for pre in self.preRollBuffers {
              self.recognitionRequest?.append(pre)
            }
            self.preRollBuffers.removeAll(keepingCapacity: true)
          }
        } else {
          self.voiceGateCandidateAt = 0
        }
        return
      }

      if let copiedBuffer {
        self.recognitionRequest?.append(copiedBuffer)
      }
      // 打开后留 3dB 迟滞带，避免正常说话尾音被提前截断
      if db >= self.options.speechThresholdDb - 3.0 {
        self.activeSpeechDuration += bufferDuration
        self.lastVoiceAt = now
      }
    }
  }

  private static func copyBuffer(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
    guard buffer.frameLength > 0,
          let copy = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: buffer.frameLength)
    else { return nil }
    copy.frameLength = buffer.frameLength
    if let src = buffer.floatChannelData, let dst = copy.floatChannelData {
      let chCount = Int(buffer.format.channelCount)
      let byteCount = Int(buffer.frameLength) * MemoryLayout<Float>.size
      for ch in 0..<chCount {
        memcpy(dst[ch], src[ch], byteCount)
      }
    }
    return copy
  }

  private static func computeRmsDb(buffer: AVAudioPCMBuffer) -> Float {
    guard let channelData = buffer.floatChannelData?[0] else { return -100 }
    let frameCount = Int(buffer.frameLength)
    guard frameCount > 0 else { return -100 }
    var sumSquares: Float = 0
    for i in 0..<frameCount {
      let sample = channelData[i]
      sumSquares += sample * sample
    }
    let rms = sqrt(sumSquares / Float(frameCount))
    guard rms > 1e-6 else { return -100 }
    return 20 * log10(rms)
  }

  // MARK: - 离线流式识别 + 静音自动判句

  private func beginUtteranceRecognition(preOpenedWith initialBuffers: [AVAudioPCMBuffer] = []) {
    teardownRecognition(cancelTask: true)
    startAudioEngineIfNeeded()

    guard let recognizer = speechRecognizer, recognizer.isAvailable else {
      delegate?.voiceEngine(self, didFail: "speech.unavailable", message: "当前设备语音识别不可用")
      return
    }

    let request = SFSpeechAudioBufferRecognitionRequest()
    request.shouldReportPartialResults = true
    if options.preferOnDevice && recognizer.supportsOnDeviceRecognition {
      request.requiresOnDeviceRecognition = true
    }

    let now = Date().timeIntervalSince1970
    let preOpen = !initialBuffers.isEmpty
    latestTranscript = ""
    speechDetected = preOpen
    voiceGateOpen = preOpen
    voiceGateCandidateAt = 0
    activeSpeechDuration = preOpen ? 0.2 : 0
    preRollBuffers.removeAll(keepingCapacity: true)
    speechStartedAt = preOpen ? now : 0
    lastVoiceAt = preOpen ? now : 0
    isListening = true
    recognitionRequest = request

    recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
      guard let self else { return }
      self.stateQueue.async {
        guard self.recognitionRequest === request else { return }
        if let result {
          let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
          // 只有声控门限已打开后才采纳识别文字，杜绝安静环境下的呼吸/杂音误触发
          if !text.isEmpty && self.voiceGateOpen {
            let now = Date().timeIntervalSince1970
            self.lastVoiceAt = now
            if text != self.latestTranscript {
              self.latestTranscript = text
              self.delegate?.voiceEngine(self, didEmitPartial: text)
            }
          }
          if result.isFinal {
            self.finalizeCurrentUtterance(emitIfPresent: true)
          }
        }
        if let error, self.isListening {
          // 无论是否处于打断预开态，只要当前识别任务因苹果单次任务上限或快速打断重启报错且暂无文本，
          // 都自动延时 120ms 重建识别任务，避免任务死掉导致第二次打断后不出字幕。
          if !self.latestTranscript.isEmpty {
            self.finalizeCurrentUtterance(emitIfPresent: true)
          } else {
            self.teardownRecognition(cancelTask: true)
            self.stateQueue.asyncAfter(deadline: .now() + 0.12) { [weak self] in
              guard let self, self.sessionActive, self.isListening, !self.isSpeaking else { return }
              self.beginUtteranceRecognition()
            }
          }
          _ = error
        }
      }
    }

    if preOpen {
      for buf in initialBuffers {
        request.append(buf)
      }
    }

    startSilenceTimer()
  }

  private func startSilenceTimer() {
    cancelSilenceTimer()
    let timer = DispatchSource.makeTimerSource(queue: stateQueue)
    timer.schedule(deadline: .now() + .milliseconds(200), repeating: .milliseconds(200))
    timer.setEventHandler { [weak self] in
      guard let self, self.isListening, self.voiceGateOpen else { return }
      let now = Date().timeIntervalSince1970
      let silentMs = (now - self.lastVoiceAt) * 1000
      if silentMs >= self.options.silenceMs && !self.latestTranscript.isEmpty {
        self.finalizeCurrentUtterance(emitIfPresent: true)
      } else if silentMs >= self.options.silenceMs + 500 && self.latestTranscript.isEmpty {
        // 门限被突发噪音冲开但未识别出任何有效文字：静默重置门限继续待机
        self.beginUtteranceRecognition()
      }
    }
    silenceTimer = timer
    timer.resume()
  }

  private func cancelSilenceTimer() {
    silenceTimer?.cancel()
    silenceTimer = nil
  }

  private static let fillerNoiseWords: Set<String> = [
    "嗯", "啊", "呃", "哦", "唉", "哎", "诶", "喂", "哈", "呵", "额", "噢", "喔", "嘶", "呼",
    "uh", "um", "ah", "eh", "oh", "hmm", "hm",
  ]

  private static func isMeaningfulUtterance(_ text: String, activeSpeechSec: TimeInterval) -> Bool {
    let cleaned = text.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
    if cleaned.isEmpty { return false }
    let lowered = cleaned.lowercased()
    if fillerNoiseWords.contains(lowered) { return false }
    // 短促杂音（< 320ms）且只有 1~2 个字，大概率是咳嗽/衣料摩擦误识别，直接丢弃
    if activeSpeechSec < 0.32 && cleaned.count <= 2 { return false }
    return true
  }

  private func finalizeCurrentUtterance(emitIfPresent: Bool, bypassNoiseFilter: Bool = false) {
    guard isListening else { return }
    isListening = false
    cancelSilenceTimer()
    let finalText = latestTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
    let speechSec = activeSpeechDuration
    let durationMs = speechStartedAt > 0 ? max(0, (Date().timeIntervalSince1970 - speechStartedAt) * 1000) : 0
    teardownRecognition(cancelTask: false)
    latestTranscript = ""
    speechDetected = false
    voiceGateOpen = false
    voiceGateCandidateAt = 0
    activeSpeechDuration = 0
    preRollBuffers.removeAll(keepingCapacity: true)
    guard emitIfPresent && !finalText.isEmpty else { return }
    if !bypassNoiseFilter && !Self.isMeaningfulUtterance(finalText, activeSpeechSec: speechSec) {
      // 过滤掉短促杂音/单字语气词，清空字幕并静默继续聆听，绝不误发给 Mac 端 Agent
      delegate?.voiceEngine(self, didEmitPartial: "")
      if sessionActive {
        beginUtteranceRecognition()
      }
      return
    }
    updateNowPlaying(title: "电脑端正在思考…", subtitle: options.artist, isPlaying: true)
    delegate?.voiceEngine(self, didEmitFinal: finalText, durationMs: durationMs)
  }

  private func teardownRecognition(cancelTask: Bool) {
    recognitionRequest?.endAudio()
    recognitionRequest = nil
    if cancelTask {
      recognitionTask?.cancel()
    } else {
      recognitionTask?.finish()
    }
    recognitionTask = nil
  }

  // MARK: - 播报控制与回调

  private func stopSpeakingInternal(cancelled: Bool) {
    let wasSpeaking = isSpeaking || audioPlayer != nil || speechSynthesizer.isSpeaking
    audioPlayer?.stop()
    audioPlayer = nil
    if speechSynthesizer.isSpeaking {
      speechSynthesizer.stopSpeaking(at: .immediate)
    }
    if wasSpeaking {
      finishSpeaking(cancelled: cancelled)
    }
  }

  private func finishSpeaking(cancelled: Bool) {
    let cb = speakCompletion
    speakCompletion = nil
    let wasSpeaking = isSpeaking
    isSpeaking = false
    audioPlayer = nil
    if wasSpeaking {
      delegate?.voiceEngine(self, didFinishSpeaking: cancelled)
    }
    cb?(cancelled)
  }

  func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
    stateQueue.async { [weak self] in
      guard let self, self.audioPlayer === player else { return }
      self.finishSpeaking(cancelled: !flag)
    }
  }

  func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
    stateQueue.async { [weak self] in
      guard let self, self.audioPlayer === player else { return }
      self.finishSpeaking(cancelled: true)
    }
  }

  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
    stateQueue.async { [weak self] in
      self?.finishSpeaking(cancelled: false)
    }
  }

  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
    stateQueue.async { [weak self] in
      self?.finishSpeaking(cancelled: true)
    }
  }

  // MARK: - 锁屏媒体控制（MPNowPlaying + AirPods 捏柄）

  private func installRemoteCommands() {
    guard !remoteCommandsInstalled else { return }
    remoteCommandsInstalled = true
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      let center = MPRemoteCommandCenter.shared()
      center.togglePlayPauseCommand.isEnabled = true
      center.togglePlayPauseCommand.addTarget { [weak self] _ in
        self?.handleRemoteCommand("toggle")
        return .success
      }
      center.playCommand.isEnabled = true
      center.playCommand.addTarget { [weak self] _ in
        self?.handleRemoteCommand("play")
        return .success
      }
      center.pauseCommand.isEnabled = true
      center.pauseCommand.addTarget { [weak self] _ in
        self?.handleRemoteCommand("pause")
        return .success
      }
      center.nextTrackCommand.isEnabled = true
      center.nextTrackCommand.addTarget { [weak self] _ in
        self?.handleRemoteCommand("skip")
        return .success
      }
    }
  }

  private func removeRemoteCommands() {
    guard remoteCommandsInstalled else { return }
    remoteCommandsInstalled = false
    DispatchQueue.main.async {
      let center = MPRemoteCommandCenter.shared()
      center.togglePlayPauseCommand.removeTarget(nil)
      center.playCommand.removeTarget(nil)
      center.pauseCommand.removeTarget(nil)
      center.nextTrackCommand.removeTarget(nil)
    }
  }

  private func handleRemoteCommand(_ action: String) {
    stateQueue.async { [weak self] in
      guard let self, self.sessionActive else { return }
      // AirPods 捏柄 / 锁屏暂停键：播报中立刻打断并开始聆听
      if (action == "toggle" || action == "pause" || action == "play") && self.isSpeaking {
        self.stopSpeakingInternal(cancelled: true)
        self.beginUtteranceRecognition()
      }
      self.delegate?.voiceEngine(self, didReceiveRemoteAction: action)
    }
  }

  // MARK: - 系统来电打断与蓝牙/AirPods 切换恢复

  private func installObservers() {
    let center = NotificationCenter.default
    interruptionObserver = center.addObserver(
      forName: AVAudioSession.interruptionNotification,
      object: nil,
      queue: nil
    ) { [weak self] notification in
      guard let self,
            let info = notification.userInfo,
            let rawType = info[AVAudioSessionInterruptionTypeKey] as? UInt,
            let type = AVAudioSession.InterruptionType(rawValue: rawType)
      else { return }
      self.stateQueue.async {
        if type == .began {
          self.stopSpeakingInternal(cancelled: true)
          self.teardownRecognition(cancelTask: true)
          self.isListening = false
        } else if type == .ended, self.sessionActive {
          try? self.configureAudioSession()
          self.startAudioEngineIfNeeded()
        }
      }
    }

    routeChangeObserver = center.addObserver(
      forName: AVAudioSession.routeChangeNotification,
      object: nil,
      queue: nil
    ) { [weak self] notification in
      guard let self else { return }
      let rawReason = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt ?? 0
      let reason = AVAudioSession.RouteChangeReason(rawValue: rawReason)
      self.stateQueue.async {
        guard self.sessionActive else { return }
        // 避免 overrideOutputAudioPort 自身触发递归路由变更
        if reason != .override {
          self.applyPreferredOutputRoute(AVAudioSession.sharedInstance())
        }
        // 路由切换（外放/听筒/蓝牙）可能导致硬件格式变更，重建 tap 确保播报期间打断监听不断
        if !self.audioEngine.isRunning {
          self.stopAudioEngine()
        }
        self.startAudioEngineIfNeeded()
      }
    }
  }

  private func removeObservers() {
    let center = NotificationCenter.default
    if let interruptionObserver { center.removeObserver(interruptionObserver) }
    if let routeChangeObserver { center.removeObserver(routeChangeObserver) }
    interruptionObserver = nil
    routeChangeObserver = nil
  }
}
