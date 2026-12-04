import Foundation

struct NativeLoopConnectionConfig {
  let baseUrl: String
  let token: String
  let clientId: String
  var engine: String?
  var conversationId: String?
  var autoLoop: Bool = true
  var ttsProvider: String?
  var ttsVoice: String?
  var ttsRate: Double?
}

protocol PopVoiceCallNativeLoopDelegate: AnyObject {
  func nativeLoop(_ loop: PopVoiceCallNativeLoop, didUpdatePhase phase: String)
  func nativeLoop(_ loop: PopVoiceCallNativeLoop, didEmitSubtitle text: String, fullText: String?)
  func nativeLoop(_ loop: PopVoiceCallNativeLoop, didReceiveApproval requestId: String, toolName: String, argsSummary: String)
  func nativeLoop(_ loop: PopVoiceCallNativeLoop, didFail code: String, message: String)
}

/// 纯 Swift 原生锁屏对话循环（彻底绕开锁屏后可能被 iOS 降频的 RN JS 线程）：
///   1. 通过 `URLSessionWebSocketTask` 直连 `/ws?client=<id>&slim=1`（Bearer Token 鉴权），
///      直接解析服务端快照，感知回合完成与 `pendingApproval` 审批请求；
///   2. 收到原生 VAD 判句文本后，直接经 `URLSession` 发 `POST /api/rpc` (`send_message`)；
///   3. 回合收尾产生新助手回复时，通过 `URLSession.bytes(for:)` 逐行流式读取 `POST /api/tts/stream`
///      NDJSON 帧，边收边交给 `PopVoiceCallEngine` 内存播报（服务端失败自动退回系统离线 TTS）；
///   4. 人声打断或 AirPods 捏柄触发时立即取消当前 Swift `Task`（断开上游 HTTP 流，经中继秒停合成）
///      并直接恢复聆听；播完后若开启 `autoLoop` 则自动续听下一句。
final class PopVoiceCallNativeLoop: NSObject, URLSessionWebSocketDelegate {
  weak var delegate: PopVoiceCallNativeLoopDelegate?

  private let engine: PopVoiceCallEngine
  private var config: NativeLoopConnectionConfig?
  private let queue = DispatchQueue(label: "cn.xs25.popagent.voice.nativeloop")

  private lazy var urlSession: URLSession = {
    let cfg = URLSessionConfiguration.default
    cfg.waitsForConnectivity = true
    cfg.allowsCellularAccess = true
    cfg.timeoutIntervalForRequest = 60
    cfg.timeoutIntervalForResource = 300
    return URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
  }()

  private var wsTask: URLSessionWebSocketTask?
  private var pingTimer: DispatchSourceTimer?
  private var activeSpeakTask: Task<Void, Never>?
  private var reqSeq: Int = 0

  private var active = false
  private var waitingReply = false
  private var lastSpokenMessageId: String?
  private var lastNotifiedApprovalId: String?
  private var lastKnownRunningStatus: String = "idle"
  private var reconnectAttempt: Int = 0
  private var reconnectTimer: DispatchSourceTimer?

  private final class QueuedSentence {
    let text: String
    var prefetchTask: Task<Data?, Never>?

    init(text: String, prefetchTask: Task<Data?, Never>? = nil) {
      self.text = text
      self.prefetchTask = prefetchTask
    }
  }

  // 实时流式边生成边播报状态（在 queue 中维护）
  private var streamMessageId: String?
  private var streamRawText: String = ""
  private var streamQueueCursor: Int = 0
  private var streamSpokenChars: Int = 0
  private var streamBudgetReached: Bool = false
  private var streamDidEnqueueAny: Bool = false
  private var streamTurnFinished: Bool = false
  private var pendingSentences: [QueuedSentence] = []
  private var currentFetchTask: Task<Data?, Never>?
  private var speechSessionToken: Int = 0
  private let maxSpokenSummaryChars: Int = 160

  init(engine: PopVoiceCallEngine) {
    self.engine = engine
    super.init()
  }

  var isActive: Bool {
    queue.sync { active }
  }

  func start(config: NativeLoopConnectionConfig) {
    queue.async { [weak self] in
      guard let self else { return }
      self.stopInternal()
      self.config = config
      self.active = true
      self.waitingReply = false
      self.lastSpokenMessageId = nil
      self.lastNotifiedApprovalId = nil
      self.reconnectAttempt = 0
      self.connectWebSocketLocked()
    }
  }

  func stop() {
    queue.async { [weak self] in
      self?.stopInternal()
    }
  }

  func updateConfig(
    engine: String?,
    conversationId: String?,
    autoLoop: Bool?,
    ttsProvider: String? = nil,
    ttsVoice: String? = nil,
    ttsRate: Double? = nil
  ) {
    queue.async { [weak self] in
      guard let self, var current = self.config else { return }
      let engineChanged = engine != nil && !engine!.isEmpty && engine != current.engine
      let convChanged = conversationId != nil && !conversationId!.isEmpty && conversationId != current.conversationId
      if let engine, !engine.isEmpty { current.engine = engine }
      if let conversationId, !conversationId.isEmpty { current.conversationId = conversationId }
      if let autoLoop { current.autoLoop = autoLoop }
      if let ttsProvider {
        current.ttsProvider = ttsProvider.isEmpty ? nil : ttsProvider
      }
      if let ttsVoice {
        current.ttsVoice = ttsVoice.isEmpty ? nil : ttsVoice
      }
      if let ttsRate, ttsRate >= 0.5 && ttsRate <= 2.0 {
        current.ttsRate = ttsRate
      }
      self.config = current
      if self.active && (engineChanged || convChanged) {
        self.lastSpokenMessageId = nil
        self.bindTargetContextLocked(cfg: current)
      }
    }
  }

  /// 取消当前正在进行的流式 TTS HTTP 拉取与原生播报（用于人声打断 / AirPods 捏柄 / 挂断）
  func cancelCurrentSpeech() {
    queue.async { [weak self] in
      guard let self else { return }
      self.speechSessionToken += 1
      self.activeSpeakTask?.cancel()
      self.activeSpeakTask = nil
      self.resetStreamingTurnLocked()
      self.waitingReply = false
    }
    engine.stopSpeaking()
  }

  private func resetStreamingTurnLocked() {
    streamMessageId = nil
    streamRawText = ""
    streamQueueCursor = 0
    streamSpokenChars = 0
    streamBudgetReached = false
    streamDidEnqueueAny = false
    streamTurnFinished = false
    currentFetchTask?.cancel()
    currentFetchTask = nil
    for item in pendingSentences {
      item.prefetchTask?.cancel()
    }
    pendingSentences.removeAll(keepingCapacity: true)
  }

  /// 原生 VAD 判句完成后的直接入口：不经过 JS 线程，直接发 RPC 给电脑端
  func handleNativeUtteranceFinal(_ text: String) {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }

    queue.async { [weak self] in
      guard let self, self.active, let cfg = self.config else { return }
      self.speechSessionToken += 1
      self.activeSpeakTask?.cancel()
      self.activeSpeakTask = nil
      self.resetStreamingTurnLocked()
      self.waitingReply = true
      let mode = self.lastKnownRunningStatus == "streaming" ? "steer" : "now"
      self.delegate?.nativeLoop(self, didUpdatePhase: "thinking")
      self.engine.updateNowPlaying(title: "电脑端正在执行…", subtitle: "PopAgent", isPlaying: true)
      self.sendRpcSendMessage(cfg: cfg, text: trimmed, mode: mode)
    }
  }

  // MARK: - 内部连接与状态清理

  private func stopInternal() {
    active = false
    waitingReply = false
    speechSessionToken += 1
    resetStreamingTurnLocked()
    activeSpeakTask?.cancel()
    activeSpeakTask = nil
    pingTimer?.cancel()
    pingTimer = nil
    reconnectTimer?.cancel()
    reconnectTimer = nil
    wsTask?.cancel(with: .normalClosure, reason: nil)
    wsTask = nil
  }

  private func buildWsUrl(cfg: NativeLoopConnectionConfig) -> URL? {
    guard var comps = URLComponents(string: cfg.baseUrl) else { return nil }
    comps.scheme = comps.scheme == "https" ? "wss" : "ws"
    let basePath = comps.path.hasSuffix("/") ? String(comps.path.dropLast()) : comps.path
    comps.path = "\(basePath)/ws"
    comps.queryItems = [
      URLQueryItem(name: "client", value: cfg.clientId),
      URLQueryItem(name: "slim", value: "1"),
    ]
    return comps.url
  }

  private func connectWebSocketLocked() {
    guard active, let cfg = config, let wsUrl = buildWsUrl(cfg: cfg) else { return }
    wsTask?.cancel(with: .normalClosure, reason: nil)

    var request = URLRequest(url: wsUrl)
    request.setValue("Bearer \(cfg.token)", forHTTPHeaderField: "Authorization")
    if #available(iOS 14.5, *) {
      request.assumesHTTP3Capable = false
    }
    let task = urlSession.webSocketTask(with: request)
    wsTask = task
    task.resume()
    receiveNextMessage(task: task)

    pingTimer?.cancel()
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + .seconds(20), repeating: .seconds(20))
    timer.setEventHandler { [weak self, weak task] in
      guard let self, self.active, let task, self.wsTask === task else { return }
      task.sendPing { error in
        if error != nil {
          self.scheduleReconnect()
        }
      }
    }
    pingTimer = timer
    timer.resume()
  }

  private func scheduleReconnect() {
    queue.async { [weak self] in
      guard let self, self.active else { return }
      if self.reconnectTimer != nil { return }
      let delaySec = min(10.0, pow(2.0, Double(self.reconnectAttempt)) * 0.8)
      self.reconnectAttempt += 1
      let timer = DispatchSource.makeTimerSource(queue: self.queue)
      timer.schedule(deadline: .now() + delaySec)
      timer.setEventHandler { [weak self] in
        guard let self else { return }
        self.reconnectTimer?.cancel()
        self.reconnectTimer = nil
        self.connectWebSocketLocked()
      }
      self.reconnectTimer = timer
      timer.resume()
    }
  }

  private func receiveNextMessage(task: URLSessionWebSocketTask) {
    task.receive { [weak self] result in
      guard let self else { return }
      switch result {
      case .failure:
        self.scheduleReconnect()
      case .success(let message):
        if case .string(let text) = message {
          self.handleServerJson(text)
        }
        self.queue.async {
          if self.active && self.wsTask === task {
            self.receiveNextMessage(task: task)
          }
        }
      }
    }
  }

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didOpenWithProtocol protocol: String?
  ) {
    queue.async { [weak self] in
      guard let self, self.wsTask === webSocketTask, let cfg = self.config else { return }
      self.reconnectAttempt = 0
      self.bindTargetContextLocked(cfg: cfg)
    }
  }

  /// 将 Swift 语音通道的 `clientId` 显式绑定到当前目标 Agent（引擎）与会话，
  /// 避免在未知默认 Agent/项目下误建神秘会话。
  private func bindTargetContextLocked(cfg: NativeLoopConnectionConfig) {
    let finishWithState = { [weak self] in
      guard let self else { return }
      self.queue.async {
        guard self.active, let latestCfg = self.config else { return }
        self.sendRpcGetState(cfg: latestCfg)
      }
    }
    let bindConversation = { [weak self] in
      guard let self else { return }
      if let convId = cfg.conversationId, !convId.isEmpty {
        self.sendRpc(cfg: cfg, body: ["type": "switch_conversation", "payload": ["conversationId": convId]], retriesLeft: 2) { _ in
          finishWithState()
        }
      } else {
        finishWithState()
      }
    }
    if let eng = cfg.engine, !eng.isEmpty {
      sendRpc(cfg: cfg, body: ["type": "set_engine", "payload": ["engine": eng]], retriesLeft: 2) { _ in
        bindConversation()
      }
    } else {
      bindConversation()
    }
  }

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
    reason: Data?
  ) {
    let rawCode = closeCode.rawValue
    if rawCode == 4001 || rawCode == 4401 || rawCode == 4403 {
      queue.async { [weak self] in
        guard let self else { return }
        self.stopInternal()
        self.delegate?.nativeLoop(self, didFail: "auth.revoked", message: "设备已被桌面端移除，请重新扫码配对")
      }
      return
    }
    scheduleReconnect()
  }

  // MARK: - 快照解析与自动触发流式 TTS

  private func handleServerJson(_ raw: String) {
    guard let data = raw.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          (obj["type"] as? String) == "event",
          let eventName = obj["event"] as? String
    else { return }

    // 实时文本增量（message_delta）：不等整轮结束，边生成边分句进 TTS 队列秒播
    if eventName == "message_delta", let delta = obj["text"] as? String, !delta.isEmpty {
      let convId = obj["conversationId"] as? String
      let msgId = obj["messageId"] as? String
      queue.async { [weak self] in
        guard let self, self.active, self.waitingReply, let cfg = self.config else { return }
        if let targetConv = cfg.conversationId, !targetConv.isEmpty,
           let convId, !convId.isEmpty, convId != targetConv
        {
          return
        }
        if let msgId, !msgId.isEmpty, msgId != self.streamMessageId {
          self.streamMessageId = msgId
        }
        self.handleLiveTextDeltaLocked(cfg: cfg, delta: delta)
      }
      return
    }

    guard eventName == "snapshot",
          let snapshot = obj["snapshot"] as? [String: Any]
    else { return }

    queue.async { [weak self] in
      guard let self, self.active else { return }

      if let activeObj = snapshot["active"] as? [String: Any],
         let convId = activeObj["conversationId"] as? String,
         !convId.isEmpty
      {
        self.config?.conversationId = convId
      }

      if let running = snapshot["running"] as? [String: Any],
         let status = running["status"] as? String
      {
        self.lastKnownRunningStatus = status
      }
      if let convId = self.config?.conversationId,
         let byConv = snapshot["runningByConversation"] as? [String: Any]
      {
        if let convRunning = byConv[convId] as? [String: Any],
           let convStatus = convRunning["status"] as? String
        {
          self.lastKnownRunningStatus = convStatus
        } else if self.lastKnownRunningStatus != "idle" && byConv[convId] == nil {
          self.lastKnownRunningStatus = "idle"
        }
      }

      // 1. 检测锁屏中的审批强提醒
      if let approval = snapshot["pendingApproval"] as? [String: Any],
         let reqId = approval["requestId"] as? String,
         reqId != self.lastNotifiedApprovalId
      {
        self.lastNotifiedApprovalId = reqId
        let toolName = (approval["toolName"] as? String) ?? "工具调用"
        let argsSummary = (approval["argsSummary"] as? String) ?? ""
        self.engine.updateNowPlaying(title: "⚠️ 需要审批：\(toolName)", subtitle: "PopAgent", isPlaying: true)
        self.delegate?.nativeLoop(self, didReceiveApproval: reqId, toolName: toolName, argsSummary: argsSummary)
        self.engine.speakSystemTts("电脑端需要你审批 \(toolName)，请确认。", rate: 0.52, language: "zh-CN") { _ in }
      } else if snapshot["pendingApproval"] == nil || snapshot["pendingApproval"] is NSNull {
        self.lastNotifiedApprovalId = nil
      }

      // 2. 提取最新一条助手文本消息
      let latestReply = Self.extractLastAssistantMessage(from: snapshot)
      if self.lastSpokenMessageId == nil {
        // 首次拿到快照时记录基线，避免重读历史旧消息
        self.lastSpokenMessageId = latestReply?.id ?? ""
        return
      }

      // 3. 回合刚结束且有新回复 -> 若已通过 message_delta 实时起播则只收尾残句，否则整段回退播报
      if self.waitingReply, self.lastKnownRunningStatus == "idle", let latest = latestReply,
         latest.id != self.lastSpokenMessageId
      {
        self.lastSpokenMessageId = latest.id
        self.waitingReply = false
        if let cfg = self.config {
          if self.streamDidEnqueueAny {
            self.finishLiveStreamingTurnLocked(cfg: cfg, finalRawText: latest.text)
          } else {
            self.startNativeStreamingTtsLocked(cfg: cfg, text: latest.text)
          }
        }
      }
    }
  }

  private static func extractLastAssistantMessage(from snapshot: [String: Any]) -> (id: String, text: String)? {
    guard let active = snapshot["active"] as? [String: Any],
          let messages = active["messages"] as? [[String: Any]]
    else { return nil }

    for msg in messages.reversed() {
      guard (msg["role"] as? String) == "assistant",
            let id = msg["id"] as? String,
            let blocks = msg["blocks"] as? [[String: Any]]
      else { continue }
      let texts = blocks.compactMap { block -> String? in
        guard (block["kind"] as? String) == "text",
              let text = block["text"] as? String
        else { return nil }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
      }
      if !texts.isEmpty {
        return (id: id, text: texts.joined(separator: "\n"))
      }
    }
    return nil
  }

  // MARK: - 原生 HTTP RPC 与逐行流式 TTS

  private func sendRpcGetState(cfg: NativeLoopConnectionConfig) {
    sendRpc(cfg: cfg, body: ["type": "get_state"], retriesLeft: 2) { _ in }
  }

  private func sendRpcSendMessage(cfg: NativeLoopConnectionConfig, text: String, mode: String) {
    let body: [String: Any] = [
      "type": "send_message",
      "payload": [
        "text": text,
        "mode": mode,
      ],
    ]
    sendRpc(cfg: cfg, body: body, retriesLeft: 2) { [weak self] ok in
      guard let self, !ok else { return }
      self.queue.async {
        self.waitingReply = false
        self.delegate?.nativeLoop(self, didUpdatePhase: "idle")
      }
    }
  }

  private func sendRpc(
    cfg: NativeLoopConnectionConfig,
    body: [String: Any],
    retriesLeft: Int = 2,
    completion: @escaping (Bool) -> Void
  ) {
    guard let url = URL(string: "\(cfg.baseUrl)/api/rpc") else {
      completion(false)
      return
    }
    reqSeq += 1
    var full = body
    full["id"] = "ios-native-\(reqSeq)"
    guard let jsonData = try? JSONSerialization.data(withJSONObject: full) else {
      completion(false)
      return
    }

    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.httpBody = jsonData
    request.cachePolicy = .reloadIgnoringLocalCacheData
    // 禁用 HTTP/3 (QUIC)：国内 5G + Cloudflare alt-svc h3 常因运营商 UDP 丢包触发 -1005 断连
    if #available(iOS 14.5, *) {
      request.assumesHTTP3Capable = false
    }
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue("Bearer \(cfg.token)", forHTTPHeaderField: "Authorization")
    request.setValue(cfg.clientId, forHTTPHeaderField: "x-agent-client")

    urlSession.dataTask(with: request) { [weak self] _, response, error in
      guard let self else {
        completion(false)
        return
      }
      if let error {
        let nsErr = error as NSError
        let isTransient = nsErr.domain == NSURLErrorDomain && (
          nsErr.code == NSURLErrorNetworkConnectionLost ||
          nsErr.code == NSURLErrorTimedOut ||
          nsErr.code == NSURLErrorCannotConnectToHost
        )
        if isTransient && retriesLeft > 0 {
          self.queue.asyncAfter(deadline: .now() + 0.45) { [weak self] in
            guard let self, self.active else {
              completion(false)
              return
            }
            self.sendRpc(cfg: cfg, body: body, retriesLeft: retriesLeft - 1, completion: completion)
          }
          return
        }
        self.delegate?.nativeLoop(self, didFail: "rpc.network", message: error.localizedDescription)
        completion(false)
        return
      }
      let status = (response as? HTTPURLResponse)?.statusCode ?? 500
      if status == 401 {
        self.delegate?.nativeLoop(self, didFail: "auth.revoked", message: "设备登录已失效，请重新扫码配对")
        completion(false)
        return
      }
      if status == 503 {
        self.delegate?.nativeLoop(self, didFail: "host.offline", message: "目标电脑当前离线或已休眠")
        completion(false)
        return
      }
      completion(status >= 200 && status < 300)
    }.resume()
  }

  /// 仅剥离内部快捷按钮指令 `[[action:...]]`，完整保留标题、列表、加粗、代码块等 Markdown 排版供语音页美观渲染
  private static func stripActionDirectives(_ input: String) -> String {
    var text = input.replacingOccurrences(of: "\r\n", with: "\n")
      .replacingOccurrences(of: "\r", with: "\n")
    if let regex = try? NSRegularExpression(pattern: #"\[{2,}\s*(?:action|suggest)\s*:[^\]]*\]{2,}"#, options: [.caseInsensitive]) {
      let range = NSRange(text.startIndex..<text.endIndex, in: text)
      text = regex.stringByReplacingMatches(in: text, options: [], range: range, withTemplate: "")
    }
    return text.replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private static func stripMarkdownForDisplay(_ input: String) -> String {
    var text = input.replacingOccurrences(of: "\r\n", with: "\n")
      .replacingOccurrences(of: "\r", with: "\n")
    let rules: [(String, String)] = [
      (#"\[{2,}\s*(?:action|suggest)\s*:[^\]]*\]{2,}"#, ""),
      (#"```[\s\S]*?(?:```|$)"#, "\n"),
      (#"!\[[^\]]*\]\([^)]*\)"#, ""),
      (#"\[([^\]]+)\]\([^)]+\)"#, "$1"),
      (#"\b(?:https?|file)://\S+"#, ""),
      (#"<[^>]+>"#, ""),
      (#"(?m)^\s*[-*_]{3,}\s*$"#, ""),
      (#"(?m)^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$"#, ""),
      (#"\|"#, " "),
      (#"(?m)^\s{0,3}#{1,6}\s+"#, ""),
      (#"(?m)^\s{0,3}>\s?"#, ""),
      (#"(?m)^\s*[-*+•]\s+\[[ xX]\]\s+"#, ""),
      (#"(?m)^\s*[-*+•]\s+"#, ""),
      (#"`+([^`\n]+)`+"#, "$1"),
      (#"(\*\*\*|\*\*|__|~~)(.*?)\1"#, "$2"),
      (#"[*`~]+"#, ""),
      (#"(^|\s)#{1,6}(?=\s|$)"#, "$1"),
    ]
    for (pattern, replacement) in rules {
      if let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) {
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        text = regex.stringByReplacingMatches(in: text, options: [], range: range, withTemplate: replacement)
      }
    }
    let lines = text.components(separatedBy: "\n").map {
      $0.replacingOccurrences(of: #"[ \t]{2,}"#, with: " ", options: .regularExpression)
        .trimmingCharacters(in: .whitespaces)
    }
    return lines.joined(separator: "\n")
      .replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private static func extractKeyPointsForFallback(_ input: String, maxChars: Int = 220) -> String {
    let cleaned = stripMarkdownForDisplay(input)
    if cleaned.isEmpty {
      return input.contains("```") ? "代码已经生成好了，详情请看屏幕。" : ""
    }
    let flat = cleaned
      .replacingOccurrences(of: #"\n+"#, with: "。", options: .regularExpression)
      .replacingOccurrences(of: #"([。！？!?；;，,：:])\s*。+"#, with: "$1", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    if flat.count <= maxChars { return flat }
    let prefix = String(flat.prefix(maxChars))
    let minCut = Int(Double(maxChars) * 0.45)
    if let idx = prefix.lastIndex(where: { "。！？!?；;".contains($0) }),
       prefix.distance(from: prefix.startIndex, to: idx) >= minCut
    {
      return String(prefix[...idx])
    }
    return prefix + "。"
  }

  private func startNativeStreamingTtsLocked(cfg: NativeLoopConnectionConfig, text: String) {
    activeSpeakTask?.cancel()
    let richFull = Self.stripActionDirectives(text)
    let fallbackSpoken = Self.extractKeyPointsForFallback(text)
    let displayFull = richFull.isEmpty ? fallbackSpoken : richFull
    delegate?.nativeLoop(self, didUpdatePhase: "speaking")
    delegate?.nativeLoop(self, didEmitSubtitle: fallbackSpoken.isEmpty ? displayFull : fallbackSpoken, fullText: displayFull)

    let task = Task { [weak self] in
      guard let self else { return }
      var playedAny = false
      var wasCancelled = false
      let latestFullText = displayFull

      if let url = URL(string: "\(cfg.baseUrl)/api/tts/stream") {
        var reqBody: [String: Any] = ["text": text, "concise": true]
        if let provider = cfg.ttsProvider { reqBody["provider"] = provider }
        if let voice = cfg.ttsVoice { reqBody["voice"] = voice }
        if let rate = cfg.ttsRate { reqBody["rate"] = rate }

        if let bodyData = try? JSONSerialization.data(withJSONObject: reqBody) {
          var request = URLRequest(url: url)
          request.httpMethod = "POST"
          request.httpBody = bodyData
          request.cachePolicy = .reloadIgnoringLocalCacheData
          if #available(iOS 14.5, *) {
            request.assumesHTTP3Capable = false
          }
          request.setValue("application/json", forHTTPHeaderField: "Content-Type")
          request.setValue("Bearer \(cfg.token)", forHTTPHeaderField: "Authorization")
          request.setValue(cfg.clientId, forHTTPHeaderField: "x-agent-client")

          do {
            let (bytes, response) = try await self.urlSession.bytes(for: request)
            if let http = response as? HTTPURLResponse, http.statusCode >= 200 && http.statusCode < 300 {
              for try await line in bytes.lines {
                if Task.isCancelled {
                  wasCancelled = true
                  break
                }
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty { continue }
                guard let lineData = trimmed.data(using: .utf8),
                      let frame = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any]
                else { continue }

                if (frame["type"] as? String) == "meta" {
                  if let metaSpoken = frame["spokenText"] as? String, !metaSpoken.isEmpty {
                    self.delegate?.nativeLoop(self, didEmitSubtitle: metaSpoken, fullText: latestFullText)
                  }
                } else if (frame["type"] as? String) == "audio",
                          let b64 = frame["audioBase64"] as? String
                {
                  playedAny = true
                  if let segText = frame["text"] as? String, !segText.isEmpty {
                    self.delegate?.nativeLoop(self, didEmitSubtitle: segText, fullText: latestFullText)
                  }
                  let cancelled = await self.playAudioSegmentAsync(b64)
                  if cancelled || Task.isCancelled {
                    wasCancelled = true
                    break
                  }
                }
              }
            }
          } catch {
            if Task.isCancelled { wasCancelled = true }
          }
        }
      }

      // 服务端 TTS 失败且未被用户打断：无缝回落到 iOS 离线系统语音播报（只念清洗后的要点）
      if !playedAny && !wasCancelled && !Task.isCancelled {
        let offlineText = fallbackSpoken.isEmpty ? displayFull : fallbackSpoken
        wasCancelled = await self.playSystemTtsAsync(offlineText)
      }

      self.queue.async { [weak self] in
        guard let self, self.active else { return }
        if !wasCancelled && !Task.isCancelled {
          if self.config?.autoLoop == true {
            self.delegate?.nativeLoop(self, didUpdatePhase: "listening")
            self.engine.startListening()
          } else {
            self.delegate?.nativeLoop(self, didUpdatePhase: "idle")
          }
        }
      }
    }
    activeSpeakTask = task
  }

  // MARK: - 实时流式分句 TTS 流水线（边收 message_delta 边出声）

  private static let lowPriorityHeadingRegex = try? NSRegularExpression(
    pattern: #"^(?:详细|细节|修改文件|修改内容|改动明细|变更清单|代码|日志|输出|验证|验证步骤|参考|附录|details?|diff|logs?|files?\s+changed|verification)"#,
    options: [.caseInsensitive]
  )

  private static func isLowPriorityHeading(_ line: String) -> Bool {
    guard let regex = lowPriorityHeadingRegex else { return false }
    let range = NSRange(line.startIndex..<line.endIndex, in: line)
    return regex.firstMatch(in: line, options: [], range: range) != nil
  }

  /// 增量收到模型 delta：立刻推送富文本 Markdown 全文供语音页排版展示，并把已闭合的完整短句推入流式 TTS 队列
  private func handleLiveTextDeltaLocked(cfg: NativeLoopConnectionConfig, delta: String) {
    streamRawText += delta
    let richFull = Self.stripActionDirectives(streamRawText)
    if !richFull.isEmpty {
      delegate?.nativeLoop(self, didEmitSubtitle: Self.stripMarkdownForDisplay(richFull), fullText: richFull)
    }

    // 处于未闭合代码块内时暂停抽句，等代码块闭合后再继续
    let fenceCount = streamRawText.components(separatedBy: "```").count - 1
    if fenceCount % 2 == 1 { return }
    if streamBudgetReached { return }

    // 去掉表格行和次要细节小节，只对高价值正文做实时切句
    let filtered = Self.stripTablesAndLowPrioritySections(streamRawText)
    let speakable = Self.stripMarkdownForDisplay(filtered)
    guard speakable.count > streamQueueCursor else { return }

    let startIdx = speakable.index(speakable.startIndex, offsetBy: streamQueueCursor)
    let remaining = String(speakable[startIdx...])

    let isFirst = !streamDidEnqueueAny
    if let (sentence, consumedCount) = Self.popNextSpeakableChunk(from: remaining, allowCommaBreak: isFirst, flushTail: false) {
      streamQueueCursor += consumedCount
      enqueueLiveSentenceLocked(cfg: cfg, sentence: sentence, fullText: richFull)
    }
  }

  /// 回合结束：把残余的最后半句送入播报队列（如果在要点字数预算内），并标记本轮文本生成完毕
  private func finishLiveStreamingTurnLocked(cfg: NativeLoopConnectionConfig, finalRawText: String) {
    let richFull = Self.stripActionDirectives(finalRawText)
    if !richFull.isEmpty {
      delegate?.nativeLoop(self, didEmitSubtitle: Self.stripMarkdownForDisplay(richFull), fullText: richFull)
    }
    if !streamBudgetReached {
      let filtered = Self.stripTablesAndLowPrioritySections(finalRawText)
      let speakable = Self.stripMarkdownForDisplay(filtered)
      if speakable.count > streamQueueCursor {
        let startIdx = speakable.index(speakable.startIndex, offsetBy: streamQueueCursor)
        let remaining = String(speakable[startIdx...])
        if let (tail, consumedCount) = Self.popNextSpeakableChunk(from: remaining, allowCommaBreak: false, flushTail: true) {
          streamQueueCursor += consumedCount
          enqueueLiveSentenceLocked(cfg: cfg, sentence: tail, fullText: richFull)
        }
      }
    }
    streamTurnFinished = true
    ensureLiveQueueWorkerLocked(cfg: cfg)
  }

  private static func stripTablesAndLowPrioritySections(_ raw: String) -> String {
    let normalized = raw.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
    var out: [String] = []
    var skipping = false
    for rawLine in normalized.components(separatedBy: "\n") {
      let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
      if trimmed.hasPrefix("|") && trimmed.hasSuffix("|") { continue }
      let plainHeading = trimmed.replacingOccurrences(of: #"^#{1,6}\s+"#, with: "", options: .regularExpression)
      if isLowPriorityHeading(plainHeading) {
        skipping = true
        continue
      }
      if !skipping {
        out.append(rawLine)
      }
    }
    return out.joined(separator: "\n")
  }

  /// 从增量缓冲区切出下一句可播报的纯文本（返回：句子 + 消耗的字符数）
  private static func popNextSpeakableChunk(
    from text: String,
    allowCommaBreak: Bool,
    flushTail: Bool
  ) -> (String, Int)? {
    let chars = Array(text)
    if chars.isEmpty { return nil }
    let strongStops: Set<Character> = ["。", "！", "？", "!", "?", "；", ";", "\n"]
    let softStops: Set<Character> = ["，", ",", "："]

    // 优先在句末标点或换行处切句（≥ 6 字即可立刻起播）
    for (idx, ch) in chars.enumerated() {
      if strongStops.contains(ch) && idx >= 5 {
        let piece = String(chars[0...idx]).trimmingCharacters(in: .whitespacesAndNewlines)
        if !piece.isEmpty { return (piece, idx + 1) }
      }
      // 首句为了压低首字延迟：满 20 字遇到逗号即可先开口播报
      if allowCommaBreak && softStops.contains(ch) && idx >= 18 {
        let piece = String(chars[0...idx]).trimmingCharacters(in: .whitespacesAndNewlines)
        if !piece.isEmpty { return (piece, idx + 1) }
      }
      // 防止超长无标点句卡住播报
      if idx >= 56 && (softStops.contains(ch) || ch == " ") {
        let piece = String(chars[0...idx]).trimmingCharacters(in: .whitespacesAndNewlines)
        if !piece.isEmpty { return (piece, idx + 1) }
      }
    }

    if flushTail {
      let piece = text.trimmingCharacters(in: .whitespacesAndNewlines)
      if !piece.isEmpty { return (piece, chars.count) }
    }
    return nil
  }

  private func enqueueLiveSentenceLocked(cfg: NativeLoopConnectionConfig, sentence: String, fullText: String) {
    let cleaned = sentence
      .replacingOccurrences(of: #"\n+"#, with: "。", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    guard cleaned.count >= 2 else { return }

    let remainBudget = maxSpokenSummaryChars - streamSpokenChars
    if remainBudget <= 0 {
      streamBudgetReached = true
      return
    }
    let toSpeak: String
    if cleaned.count > remainBudget && streamDidEnqueueAny {
      streamBudgetReached = true
      return
    } else if cleaned.count > remainBudget {
      toSpeak = String(cleaned.prefix(remainBudget)) + "。"
      streamBudgetReached = true
    } else {
      toSpeak = cleaned
      if streamSpokenChars + cleaned.count >= maxSpokenSummaryChars {
        streamBudgetReached = true
      }
    }

    streamSpokenChars += toSpeak.count
    streamDidEnqueueAny = true
    let item = QueuedSentence(text: toSpeak)
    // 队列为空时立即并行预取（相当于播第 N 句时自动预取刚生成的第 N+1 句），最多只超前 1 句避免打断浪费
    if pendingSentences.isEmpty {
      item.prefetchTask = startPrefetchTask(cfg: cfg, sentence: toSpeak)
    }
    pendingSentences.append(item)
    delegate?.nativeLoop(self, didUpdatePhase: "speaking")
    delegate?.nativeLoop(self, didEmitSubtitle: toSpeak, fullText: fullText.isEmpty ? toSpeak : fullText)
    ensureLiveQueueWorkerLocked(cfg: cfg)
  }

  private func startPrefetchTask(cfg: NativeLoopConnectionConfig, sentence: String) -> Task<Data?, Never> {
    Task { [weak self] in
      guard let self, !Task.isCancelled else { return nil }
      return await self.fetchSingleSentenceAudio(cfg: cfg, sentence: sentence)
    }
  }

  private func ensureLiveQueueWorkerLocked(cfg: NativeLoopConnectionConfig) {
    if activeSpeakTask != nil { return }
    let token = speechSessionToken
    let task = Task { [weak self] in
      guard let self else { return }
      var playedCount = 0
      var wasCancelled = false

      while !Task.isCancelled {
        let state: (item: QueuedSentence?, fetchTask: Task<Data?, Never>?, finished: Bool, valid: Bool) = self.queue.sync {
          guard self.active && self.speechSessionToken == token else { return (nil, nil, true, false) }
          if !self.pendingSentences.isEmpty {
            let head = self.pendingSentences.removeFirst()
            let headTask = head.prefetchTask ?? self.startPrefetchTask(cfg: cfg, sentence: head.text)
            head.prefetchTask = headTask
            self.currentFetchTask = headTask
            // 取出第 N 句的同时，若第 N+1 句已在队列里则立刻并行预取其音频，消除句间停顿
            if let nextHead = self.pendingSentences.first, nextHead.prefetchTask == nil {
              nextHead.prefetchTask = self.startPrefetchTask(cfg: cfg, sentence: nextHead.text)
            }
            return (head, headTask, self.streamTurnFinished, true)
          }
          return (nil, nil, self.streamTurnFinished || self.streamBudgetReached, true)
        }
        if !state.valid {
          wasCancelled = true
          break
        }
        guard let item = state.item, let fetchTask = state.fetchTask else {
          if state.finished { break }
          try? await Task.sleep(nanoseconds: 60_000_000)
          continue
        }

        let sentence = item.text
        let currentFull: String = self.queue.sync { Self.stripActionDirectives(self.streamRawText) }
        self.delegate?.nativeLoop(self, didEmitSubtitle: sentence, fullText: currentFull.isEmpty ? sentence : currentFull)

        let audioData = await fetchTask.value
        self.queue.async { [weak self] in
          if self?.currentFetchTask == fetchTask {
            self?.currentFetchTask = nil
          }
        }
        if Task.isCancelled {
          wasCancelled = true
          break
        }

        if let audioData {
          let cancelled = await self.playAudioDataAsync(audioData, isContinuation: playedCount > 0)
          playedCount += 1
          if cancelled || Task.isCancelled {
            wasCancelled = true
            break
          }
        } else {
          let cancelled = await self.playSystemTtsAsync(sentence)
          playedCount += 1
          if cancelled || Task.isCancelled {
            wasCancelled = true
            break
          }
        }
      }

      self.queue.async { [weak self] in
        guard let self, self.active, self.speechSessionToken == token else { return }
        self.activeSpeakTask = nil
        if !wasCancelled && !Task.isCancelled {
          if self.config?.autoLoop == true {
            self.delegate?.nativeLoop(self, didUpdatePhase: "listening")
            self.engine.startListening()
          } else {
            self.delegate?.nativeLoop(self, didUpdatePhase: "idle")
          }
        }
      }
    }
    activeSpeakTask = task
  }

  /// 单句直连 `/api/tts/speak` 获取原始二进制音频（省去 NDJSON + Base64 封装，延迟最低）
  private func fetchSingleSentenceAudio(cfg: NativeLoopConnectionConfig, sentence: String) async -> Data? {
    guard let url = URL(string: "\(cfg.baseUrl)/api/tts/speak") else { return nil }
    var reqBody: [String: Any] = ["text": sentence]
    if let provider = cfg.ttsProvider { reqBody["provider"] = provider }
    if let voice = cfg.ttsVoice { reqBody["voice"] = voice }
    if let rate = cfg.ttsRate { reqBody["rate"] = rate }
    guard let bodyData = try? JSONSerialization.data(withJSONObject: reqBody) else { return nil }

    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.httpBody = bodyData
    request.cachePolicy = .reloadIgnoringLocalCacheData
    if #available(iOS 14.5, *) {
      request.assumesHTTP3Capable = false
    }
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue("Bearer \(cfg.token)", forHTTPHeaderField: "Authorization")
    request.setValue(cfg.clientId, forHTTPHeaderField: "x-agent-client")

    do {
      let (data, response) = try await urlSession.data(for: request)
      guard let http = response as? HTTPURLResponse,
            http.statusCode >= 200 && http.statusCode < 300,
            !data.isEmpty
      else { return nil }
      return data
    } catch {
      return nil
    }
  }

  private func playAudioDataAsync(_ data: Data, isContinuation: Bool) async -> Bool {
    await withCheckedContinuation { continuation in
      engine.speakAudioData(data, isContinuation: isContinuation) { cancelled in
        continuation.resume(returning: cancelled)
      }
    }
  }

  private func playAudioSegmentAsync(_ base64: String) async -> Bool {
    await withCheckedContinuation { continuation in
      engine.speakAudioBase64(base64) { cancelled in
        continuation.resume(returning: cancelled)
      }
    }
  }

  private func playSystemTtsAsync(_ text: String) async -> Bool {
    await withCheckedContinuation { continuation in
      engine.speakSystemTts(text, rate: 0.52, language: "zh-CN") { cancelled in
        continuation.resume(returning: cancelled)
      }
    }
  }
}
