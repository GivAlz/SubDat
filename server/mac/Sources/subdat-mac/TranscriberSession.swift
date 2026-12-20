import CohereMetal
import CSubdatDiarizer
import Foundation
import SubdatVad

enum QualityMode: String {
    case nano
    case hybrid
    case full2b = "2b"
}

struct SessionConfig {
    var language: String = "auto"
    var mode: Engine.Mode = .clean
    var qualityMode: QualityMode = .nano
    var stepMs: Int = 250           // Fast short-chunk tail cadence
    var longStepMs: Int = 1200      // High-accuracy long-context refinement cadence
    var tailWindowSec: Double = 3.5 // Short-chunk window for ultra-low-latency edge words
    var silenceCommitMs: Int = 650  // Natural pause commit threshold
    var slideTriggerSec: Double = 16.0
    var maxWindowSec: Double = 22.0
    var silenceThreshold: Float = 0.008
    var scriptFilter: Bool = true
    var diarization: Bool = true
    var studioMode: Bool = false
    var studioChunkSec: Double = 10.0
    var drm: Bool = false
}

struct TimedWord {
    let text: String
    let start: Double // timeline seconds (video.currentTime when synced, else session seconds)
    let end: Double   // timeline seconds
    let speakerId: Int

    init(text: String, start: Double, end: Double, speakerId: Int = 0) {
        self.text = text
        self.start = start
        self.end = end
        self.speakerId = speakerId
    }
}

enum ScriptFilter {
    private enum Script {
        case latin
        case greek
        case arabic
        case hiragana
        case katakana
        case cjk
        case hangul
        case cyrillic
        case hebrew
        case thai
        case devanagari
        case otherLetter
    }

    private static func letterScript(of scalar: Unicode.Scalar) -> Script? {
        guard scalar.properties.isAlphabetic else { return nil }
        let v = scalar.value
        switch v {
        case 0x0041...0x005A, 0x0061...0x007A, // Basic Latin
             0x00C0...0x00FF,                  // Latin-1 Supplement (isAlphabetic excludes × ÷)
             0x0100...0x017F,                  // Latin Extended-A
             0x0180...0x024F,                  // Latin Extended-B
             0x1E00...0x1EFF,                  // Latin Extended Additional
             0x2C60...0x2C7F, 0xA720...0xA7FF, 0xAB30...0xAB6F: // Latin Extended-C/D/E
            return .latin
        case 0x0370...0x03FF, 0x1F00...0x1FFF:
            return .greek
        case 0x0400...0x04FF, 0x0500...0x052F, 0x2DE0...0x2DFF, 0xA640...0xA69F:
            return .cyrillic
        case 0x0590...0x05FF:
            return .hebrew
        case 0x0600...0x06FF, 0x0750...0x077F, 0x08A0...0x08FF, 0xFB50...0xFDFF, 0xFE70...0xFEFF:
            return .arabic
        case 0x0900...0x097F:
            return .devanagari
        case 0x0E00...0x0E7F:
            return .thai
        case 0x3040...0x309F:
            return .hiragana
        case 0x30A0...0x30FF, 0x31F0...0x31FF, 0xFF65...0xFF9F:
            return .katakana
        case 0x3400...0x4DBF, 0x4E00...0x9FFF, 0xF900...0xFAFF, 0x20000...0x2EBEF:
            return .cjk
        case 0x1100...0x11FF, 0x3130...0x318F, 0xA960...0xA97F, 0xAC00...0xD7AF, 0xD7B0...0xD7FF:
            return .hangul
        default:
            return .otherLetter
        }
    }

    private static func isAllowedScript(_ script: Script, for language: String) -> Bool {
        switch language {
        case "en", "de", "es", "fr", "it", "nl", "pl", "pt", "vi":
            return script == .latin
        case "el":
            return script == .greek || script == .latin
        case "ar":
            return script == .arabic || script == .latin
        case "ja":
            return script == .hiragana || script == .katakana || script == .cjk || script == .latin
        case "zh":
            return script == .cjk || script == .latin
        case "ko":
            return script == .hangul || script == .cjk || script == .latin
        default:
            return true
        }
    }

    private static func hasAlphanumeric(_ text: String) -> Bool {
        text.unicodeScalars.contains { CharacterSet.alphanumerics.contains($0) }
    }

    private static func countScripts(in text: String, language: String) -> (allowed: Int, disallowed: Int) {
        var allowed = 0
        var disallowed = 0
        for scalar in text.unicodeScalars {
            if let script = letterScript(of: scalar) {
                if isAllowedScript(script, for: language) {
                    allowed += 1
                } else {
                    disallowed += 1
                }
            }
        }
        return (allowed, disallowed)
    }

    private static func stripDisallowedScalars(from text: String, language: String) -> String {
        var out = String.UnicodeScalarView()
        out.reserveCapacity(text.unicodeScalars.count)
        for scalar in text.unicodeScalars {
            if let script = letterScript(of: scalar), !isAllowedScript(script, for: language) {
                continue
            }
            out.append(scalar)
        }
        return String(out).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func filterSingleToken(_ token: String, language: String, strict: Bool) -> String? {
        if !strict {
            return hasAlphanumeric(token) ? token : nil
        }
        let (allowed, disallowed) = countScripts(in: token, language: language)
        if disallowed > 0 {
            if disallowed >= allowed {
                return nil
            }
            let cleaned = stripDisallowedScalars(from: token, language: language)
            return hasAlphanumeric(cleaned) ? cleaned : nil
        }
        return hasAlphanumeric(token) ? token : nil
    }

    static func filterTokens(_ tokens: [String], language: String, enabled: Bool) -> [String] {
        guard !tokens.isEmpty else { return [] }
        let strict = enabled && language != "auto"
        if strict {
            var totalAllowed = 0
            var totalDisallowed = 0
            for tok in tokens {
                let c = countScripts(in: tok, language: language)
                totalAllowed += c.allowed
                totalDisallowed += c.disallowed
            }
            if totalDisallowed > totalAllowed {
                return []
            }
        }

        var result: [String] = []
        result.reserveCapacity(tokens.count)
        for tok in tokens {
            if let kept = filterSingleToken(tok, language: language, strict: strict) {
                result.append(kept)
            }
        }
        return result
    }

    static func filterWords(_ words: [TimedWord], language: String, enabled: Bool) -> [TimedWord] {
        guard !words.isEmpty else { return [] }
        let strict = enabled && language != "auto"
        if strict {
            var totalAllowed = 0
            var totalDisallowed = 0
            for w in words {
                let c = countScripts(in: w.text, language: language)
                totalAllowed += c.allowed
                totalDisallowed += c.disallowed
            }
            if totalDisallowed > totalAllowed {
                return []
            }
        }

        var result: [TimedWord] = []
        result.reserveCapacity(words.count)
        for w in words {
            if let kept = filterSingleToken(w.text, language: language, strict: strict) {
                if kept == w.text {
                    result.append(w)
                } else {
                    result.append(TimedWord(text: kept, start: w.start, end: w.end, speakerId: w.speakerId))
                }
            }
        }
        return result
    }
}

/// Two-tier real-time streaming ASR session:
/// 1. Fast short-chunk pass (~250 ms cadence, ~3.5 s window) for instant edge words.
/// 2. Long-context pass (~1.2 s cadence, up to 22 s window, with 10 ms word timestamps)
///    that retroactively refines earlier words, locks stable prefixes via LocalAgreement-2,
///    slides windows cleanly on word boundaries with overlap deduplication, and emits
///    timed words for accurate .srt export.
final class TranscriberSession {
    static let sampleRate = 16000
    static let supportedLanguages: Set<String> = [
        "auto", "ar", "de", "el", "en", "es", "fr", "it", "ja", "ko", "nl", "pl", "pt", "vi", "zh",
    ]

    private let engine: Engine
    private let cohere2B: Cohere2BManager
    private let engineQueue: DispatchQueue
    private let conn: WebSocketConnection
    private let backendEngineLabel: String
    private let keepWarmEnabled: Bool
    private let diarizationBackend: String
    private let verbose: Bool
    private let onQualityModeChange: ((String) -> Void)?
    private var diarizerSession: OpaquePointer?
    private var lastSpeakerId: Int = 0
    private var liveSpeakerId = 0
    private var pendingLiveSpeakerId: Int? = nil
    private var pendingLiveSpeakerVotes = 0
    private var lastLiveDiarSampleCount = 0

    private var config = SessionConfig()

    // Absolute session timeline (in samples at 16 kHz, including silence)
    private var totalSamplesReceived: Int64 = 0

    // Media timeline sync & cache-skip state
    private var mediaBaseTimeSec: Double?
    private var mediaBaseSample: Int64 = 0
    private var playbackRate: Double = 1.0
    private var isPaused = false
    private var isMuted = false
    // Buffer mode (MSE preload) only: the video's playback position, sent by the extension
    // while the buffered audio it streams runs ahead of it. Drives adaptive studio chunks.
    private var playheadSec: Double?

    // Adaptive noise-floor VAD & long-context audio buffer
    private var gate = AudioGate()
    private var windowStartSample: Int64 {
        get { gate.windowStartSample }
        set { gate.windowStartSample = newValue }
    }
    private var smoothedNoiseFloor: Float {
        gate.smoothedNoiseFloor
    }
    private var longBuffer: [Float] {
        get { gate.buffer }
        set { gate.buffer = newValue }
    }
    private var trailingSilentSamples: Int {
        get { gate.trailingSilentSamples }
        set { gate.trailingSilentSamples = newValue }
    }
    private var samplesSinceFastInfer = 0
    private var samplesSinceLongInfer = 0
    private var lastLongBufferCount = 0

    // Long-context agreement & refinement state
    private var prevLongWords: [TimedWord] = []
    private var lastLongWords: [TimedWord] = []
    private var confirmedWordCount = 0
    private var lastCommittedTail: [String] = [] // normalized last ~6 committed words for overlap dedup

    // Diarizer-only cross-chunk lookback context (up to 1.5 s of trailing committed audio)
    private static let diarLookbackMaxSamples = 24000 // 1.5 s at 16 kHz
    private var diarLookbackPcm: [Float] = []
    private var diarLookbackEndSec: Double? = nil
    private var diarLookbackSpeakerId: Int = -1

    private func clearDiarLookback() {
        diarLookbackPcm.removeAll(keepingCapacity: true)
        diarLookbackEndSec = nil
        diarLookbackSpeakerId = -1
    }

    private var lastEmittedSignature = ""
    private var utteranceId = 1
    private var closed = false
    private var lastActivityTime = DispatchTime.now()
    private var warmTimer: DispatchSourceTimer?

    init(
        engine: Engine,
        cohere2B: Cohere2BManager,
        engineQueue: DispatchQueue,
        conn: WebSocketConnection,
        backendEngineLabel: String,
        keepWarmEnabled: Bool,
        diarizer: OpaquePointer?,
        diarizationBackend: String,
        verbose: Bool = false,
        onQualityModeChange: ((String) -> Void)? = nil
    ) {
        self.engine = engine
        self.cohere2B = cohere2B
        self.engineQueue = engineQueue
        self.conn = conn
        self.backendEngineLabel = backendEngineLabel
        self.keepWarmEnabled = keepWarmEnabled
        self.diarizationBackend = diarizationBackend
        self.verbose = verbose
        self.onQualityModeChange = onQualityModeChange
        if let diarizer {
            self.diarizerSession = subdat_diarizer_session_create(diarizer, 0, 0)
        } else {
            self.diarizerSession = nil
        }
        syncGateConfig()
    }

    deinit {
        if let ds = diarizerSession {
            subdat_diarizer_session_destroy(ds)
            diarizerSession = nil
        }
    }

    private func sendReady() {
        sendJSON([
            "type": "ready",
            "backend": "cohere-metal",
            "platform": "macos",
            "engine": backendEngineLabel,
            "model": engine.model.config.model,
            "models": [
                "nano": true,
                "2bAvailable": cohere2B.isAvailable,
                "2bLoaded": cohere2B.isLoaded,
            ],
            "qualityMode": config.qualityMode.rawValue,
            "diarization": diarizationBackend,
        ])
    }

    func start() {
        engineQueue.async { [weak self] in
            guard let self, !self.closed else { return }
            self.onQualityModeChange?(self.config.qualityMode.rawValue)
            self.sendReady()

            if self.keepWarmEnabled {
                let timer = DispatchSource.makeTimerSource(queue: self.engineQueue)
                timer.schedule(deadline: .now() + .seconds(2), repeating: .milliseconds(800))
                timer.setEventHandler { [weak self] in
                    guard let self, !self.closed else { return }
                    let idleSec = Double(DispatchTime.now().uptimeNanoseconds - self.lastActivityTime.uptimeNanoseconds) / 1e9
                    if !self.isMuted && !self.isPaused && self.config.qualityMode != .full2b && idleSec >= 1.5 && idleSec <= 12.0 {
                        try? self.engine.keepWarm()
                    }
                }
                timer.resume()
                self.warmTimer = timer
            }
        }
    }

    func stop() {
        engineQueue.async { [weak self] in
            guard let self else { return }
            self.closed = true
            self.warmTimer?.cancel()
            self.warmTimer = nil
            self.longBuffer.removeAll(keepingCapacity: false)
            if let ds = self.diarizerSession {
                subdat_diarizer_session_destroy(ds)
                self.diarizerSession = nil
            }
        }
    }

    func handleControlMessage(_ text: String) {
        guard let data = text.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = obj["type"] as? String
        else { return }

        engineQueue.async { [weak self] in
            guard let self, !self.closed else { return }
            switch type {
            case "config":
                if let lang = obj["language"] as? String, Self.supportedLanguages.contains(lang) {
                    self.config.language = lang
                }
                if let modeStr = obj["mode"] as? String {
                    self.config.mode = (modeStr == "verbatim") ? .verbatim : .clean
                }
                if let step = obj["stepMs"] as? NSNumber {
                    self.config.stepMs = max(150, min(2000, step.intValue))
                }
                if let longStep = obj["longStepMs"] as? NSNumber {
                    self.config.longStepMs = max(600, min(5000, longStep.intValue))
                }
                if let tailSec = obj["tailWindowSec"] as? NSNumber {
                    self.config.tailWindowSec = max(1.5, min(6.0, tailSec.doubleValue))
                }
                if let commit = obj["silenceCommitMs"] as? NSNumber {
                    self.config.silenceCommitMs = max(250, min(4000, commit.intValue))
                }
                if let maxWin = obj["maxWindowSec"] as? NSNumber {
                    self.config.maxWindowSec = max(8.0, min(30.0, maxWin.doubleValue))
                    self.config.slideTriggerSec = max(6.0, self.config.maxWindowSec - 4.0)
                }
                if let thresh = obj["silenceThreshold"] as? NSNumber {
                    self.config.silenceThreshold = max(0.001, min(0.1, thresh.floatValue))
                }
                if let sf = obj["scriptFilter"] as? Bool {
                    self.config.scriptFilter = sf
                } else if let sfNum = obj["scriptFilter"] as? NSNumber {
                    self.config.scriptFilter = sfNum.boolValue
                }
                if let diar = obj["diarization"] as? Bool {
                    self.config.diarization = diar
                } else if let diarNum = obj["diarization"] as? NSNumber {
                    self.config.diarization = diarNum.boolValue
                }
                if let studio = obj["studioMode"] as? Bool {
                    self.config.studioMode = studio
                } else if let studioNum = obj["studioMode"] as? NSNumber {
                    self.config.studioMode = studioNum.boolValue
                }
                if let studioChunk = obj["studioChunkSec"] as? NSNumber {
                    self.config.studioChunkSec = max(5.0, min(30.0, studioChunk.doubleValue))
                }
                self.syncGateConfig()
                if let drm = obj["drm"] as? Bool {
                    self.config.drm = drm
                    if self.verbose {
                        stderrPrint("[subdat-mac] DRM log redaction \(drm ? "enabled" : "disabled")")
                    }
                } else if let drmNum = obj["drm"] as? NSNumber {
                    self.config.drm = drmNum.boolValue
                    if self.verbose {
                        stderrPrint("[subdat-mac] DRM log redaction \(self.config.drm ? "enabled" : "disabled")")
                    }
                }
                if let qmStr = obj["qualityMode"] as? String,
                   let requested = QualityMode(rawValue: qmStr)
                {
                    let prevMode = self.config.qualityMode
                    let wasLoaded = self.cohere2B.isLoaded
                    if requested == .hybrid || requested == .full2b {
                        if self.cohere2B.isAvailable {
                            if self.cohere2B.ensureLoaded() {
                                self.config.qualityMode = requested
                            } else {
                                self.config.qualityMode = .nano
                            }
                        } else {
                            self.config.qualityMode = .nano
                        }
                    } else {
                        self.config.qualityMode = .nano
                    }
                    self.onQualityModeChange?(self.config.qualityMode.rawValue)
                    if self.config.qualityMode != prevMode || self.cohere2B.isLoaded != wasLoaded || requested != self.config.qualityMode {
                        self.sendReady()
                    }
                }

            case "reset":
                let keepSpeakers = (obj["keepSpeakers"] as? Bool) ?? ((obj["keepSpeakers"] as? NSNumber)?.boolValue ?? false)
                self.playheadSec = nil
                self.resetWindow(incrementId: !self.longBuffer.isEmpty, resetTimeline: true, resetSpeakers: !keepSpeakers)

            case "flush":
                if (obj["keepTail"] as? Bool) == true {
                    // Buffer mode, the player paused appending: commit up to a word boundary and
                    // keep the last 1.5–3 s open, so the next contiguous top-up continues the
                    // window instead of starting mid-word. A short window is simply kept.
                    if !self.isMuted && self.longBuffer.count >= Self.sampleRate * 4 {
                        self.commitStudioChunk(shortTail: true)
                    }
                } else if !self.isMuted && self.longBuffer.count >= Self.sampleRate / 4 {
                    self.commitPause(trimTrailingSilence: false)
                } else {
                    self.resetWindow(incrementId: !self.longBuffer.isEmpty, resetTimeline: false)
                }
                self.sendJSON(["type": "flushed"])

            case "mediaSync":
                if let playhead = (obj["playheadSec"] as? NSNumber)?.doubleValue, playhead.isFinite {
                    self.playheadSec = playhead // buffer mode: playback position only, no timeline change
                    // The chunk target shrinks as playback nears the received audio, but between the
                    // player's top-ups no audio arrives to re-check it: check on each playhead (~1 Hz).
                    if self.config.studioMode && !self.isMuted &&
                        Double(self.longBuffer.count) / Double(Self.sampleRate) >= self.studioTargetSec() {
                        self.commitStudioChunk()
                        self.samplesSinceLongInfer = 0
                        self.samplesSinceFastInfer = 0
                    }
                    break
                }
                let currentTime = (obj["currentTime"] as? NSNumber)?.doubleValue
                let paused = (obj["paused"] as? Bool) ?? ((obj["paused"] as? NSNumber)?.boolValue ?? self.isPaused)
                let rawRate = (obj["playbackRate"] as? NSNumber)?.doubleValue
                let newRate = rawRate.map { max(0.25, min(4.0, $0)) } ?? self.playbackRate
                let rateChanged = abs(newRate - self.playbackRate) > 0.01

                if paused {
                    if self.mediaBaseTimeSec == nil, let t = currentTime, t.isFinite {
                        self.mediaBaseTimeSec = max(0.0, t)
                        self.mediaBaseSample = self.totalSamplesReceived
                    }
                    if !self.isPaused {
                        let minUtteranceSamples = (Self.sampleRate * 3) / 10 // 0.3 s
                        if !self.isMuted && self.longBuffer.count >= minUtteranceSamples {
                            self.commitPause(trimTrailingSilence: true)
                        } else {
                            self.resetWindow(incrementId: !self.longBuffer.isEmpty, resetTimeline: false)
                        }
                        self.isPaused = true
                    }
                    self.playbackRate = newRate
                    if let t = currentTime, t.isFinite {
                        self.mediaBaseTimeSec = max(0.0, t)
                        self.mediaBaseSample = self.totalSamplesReceived
                    }
                } else {
                    let wasPaused = self.isPaused
                    self.isPaused = false
                    if let t = currentTime, t.isFinite {
                        let clampedT = max(0.0, t)
                        let shouldReanchor: Bool
                        if self.mediaBaseTimeSec == nil || wasPaused || rateChanged {
                            shouldReanchor = true
                        } else {
                            let predicted = self.sampleToTimeSec(self.totalSamplesReceived)
                            shouldReanchor = abs(predicted - clampedT) > 0.6
                        }
                        self.playbackRate = newRate
                        if shouldReanchor {
                            self.mediaBaseTimeSec = clampedT
                            self.mediaBaseSample = self.totalSamplesReceived
                        }
                    } else {
                        self.playbackRate = newRate
                    }
                }

            case "seek":
                self.resetWindow(incrementId: true, resetTimeline: false)
                self.lastCommittedTail.removeAll(keepingCapacity: false)
                self.clearDiarLookback()
                self.gate.resetVad()
                if let t = (obj["currentTime"] as? NSNumber)?.doubleValue, t.isFinite {
                    self.mediaBaseTimeSec = max(0.0, t)
                    self.mediaBaseSample = self.totalSamplesReceived
                }

            case "muteAsr":
                let muted = (obj["muted"] as? Bool) ?? ((obj["muted"] as? NSNumber)?.boolValue ?? false)
                if muted && !self.isMuted {
                    self.resetWindow(incrementId: !self.longBuffer.isEmpty, resetTimeline: false)
                    self.lastCommittedTail.removeAll(keepingCapacity: false)
                    self.clearDiarLookback()
                } else if !muted && self.isMuted {
                    self.clearDiarLookback()
                }
                self.isMuted = muted

            default:
                break
            }
        }
    }

    func handleAudioPCM16(_ data: Data) {
        guard data.count >= 2 else { return }
        let sampleCount = data.count / 2
        var floats = [Float](repeating: 0, count: sampleCount)

        data.withUnsafeBytes { raw in
            let ptr = raw.bindMemory(to: Int16.self)
            for i in 0..<sampleCount {
                floats[i] = Float(Int16(littleEndian: ptr[i])) / 32768.0
            }
        }

        engineQueue.async { [weak self] in
            guard let self, !self.closed else { return }
            self.ingest(samples: floats)
        }
    }

    // MARK: - Timeline & adaptive VAD helpers

    private func syncGateConfig() {
        gate.config.silenceThreshold = config.silenceThreshold
        gate.config.silenceCommitMs = config.silenceCommitMs
        gate.config.studioMode = config.studioMode
        gate.config.studioBufferPauseMs = Self.studioBufferPauseMs
    }

    private var effectivePlaybackRate: Double {
        mediaBaseTimeSec != nil ? playbackRate : 1.0
    }

    private func sampleToTimeSec(_ sample: Int64) -> Double {
        if let baseTime = mediaBaseTimeSec {
            let deltaSec = Double(sample - mediaBaseSample) / Double(Self.sampleRate)
            return max(0.0, baseTime + deltaSec * playbackRate)
        }
        return Double(sample) / Double(Self.sampleRate)
    }

    // MARK: - Two-tier streaming pipeline

    private func ingest(samples: [Float]) {
        let frameStartSample = totalSamplesReceived
        totalSamplesReceived += Int64(samples.count)

        if isMuted || isPaused {
            if !longBuffer.isEmpty {
                resetWindow(incrementId: true, resetTimeline: false)
            }
            return
        }

        let outcome = gate.ingest(
            samples: samples,
            frameStartSample: frameStartSample,
            hasPlayhead: playheadSec != nil,
            studioTargetSec: config.studioMode ? studioTargetSec() : 0
        )

        switch outcome {
        case .droppedLeadingSilence:
            return

        case .shouldCommitPause(let trimTrailingSilence):
            samplesSinceFastInfer += samples.count
            samplesSinceLongInfer += samples.count
            commitPause(trimTrailingSilence: trimTrailingSilence)
            return

        case .shouldCommitStudioChunk:
            samplesSinceFastInfer += samples.count
            samplesSinceLongInfer += samples.count
            lastActivityTime = DispatchTime.now()
            commitStudioChunk()
            samplesSinceLongInfer = 0
            samplesSinceFastInfer = 0
            return

        case .buffered(let isSilent, let activeSpeech):
            samplesSinceFastInfer += samples.count
            samplesSinceLongInfer += samples.count
            if !isSilent {
                lastActivityTime = DispatchTime.now()
            }
            if config.studioMode {
                return
            }

            let minUtteranceSamples = gate.config.minUtteranceSamples
            let slideTriggerSamples = Int(config.slideTriggerSec * Double(Self.sampleRate))
            let maxWindowSamples = Int(config.maxWindowSec * Double(Self.sampleRate))
            let longStepSamples = (config.longStepMs * Self.sampleRate) / 1000
            let fastStepSamples = (config.stepMs * Self.sampleRate) / 1000

            // 2. Long continuous speech -> slide window cleanly using confirmed word timestamps
            if longBuffer.count >= slideTriggerSamples {
                runLongPass(forceSlide: longBuffer.count >= maxWindowSamples)
                samplesSinceLongInfer = 0
                samplesSinceFastInfer = 0
                return
            }

            // 3. Periodic high-accuracy long-context refinement pass (with LocalAgreement-2 & word timestamps)
            if activeSpeech && samplesSinceLongInfer >= longStepSamples && longBuffer.count >= (Self.sampleRate * 8) / 10 {
                runLongPass(forceSlide: false)
                samplesSinceLongInfer = 0
                samplesSinceFastInfer = 0
                return
            }

            // 4. Fast short-chunk pass for instant edge words ("Hey, mum" -> "Hey, Maria, did you" -> ...)
            if activeSpeech && samplesSinceFastInfer >= fastStepSamples && longBuffer.count >= minUtteranceSamples {
                runFastTailPass()
                samplesSinceFastInfer = 0
            }
        }
    }

    static let studioBufferPauseMs = 2000
    static let studioMinChunkSec = 8.0
    static let studioMaxChunkSec = 28.0 // cohere-metal takes up to 35 s natively
    static let studioLeadMarginSec = 3.0

    /// Studio chunk length to wait for. In buffer mode it is as long as the received audio
    /// runs ahead of playback, minus a margin, clamped to 8–28 s: right after a seek (nothing
    /// ahead) the first chunk is short; once well ahead chunks are long; and a machine that
    /// falls behind gets shorter chunks. Without a playhead (lookahead) it is studioChunkSec.
    private func studioTargetSec() -> Double {
        guard let playhead = playheadSec else { return config.studioChunkSec }
        let aheadSec = sampleToTimeSec(totalSamplesReceived) - playhead
        return min(Self.studioMaxChunkSec, max(Self.studioMinChunkSec, aheadSec - Self.studioLeadMarginSec))
    }

    private var supportsWordTimestamps: Bool {
        config.language != "zh" && config.language != "ja"
    }

    private var useDefinitive2BForFinal: Bool {
        config.qualityMode == .hybrid || config.qualityMode == .full2b
    }

    private func transcribeLong(
        _ samples: [Float],
        startSec: Double,
        use2B: Bool
    ) throws -> (text: String, words: [TimedWord], wallMs: Double, modelTier: String) {
        let rate = effectivePlaybackRate
        let duration = (Double(samples.count) / Double(Self.sampleRate)) * rate

        if use2B {
            if let res2B = cohere2B.transcribe(
                samples,
                mode: config.mode,
                language: config.language,
                timestamps: supportsWordTimestamps
            ) {
                let trimmed = res2B.text.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty && !Engine.hasLoop(trimmed) {
                    let words: [TimedWord]
                    if !res2B.words.isEmpty {
                        words = res2B.words.map {
                            TimedWord(
                                text: $0.0,
                                start: roundMs(startSec + $0.1 * rate),
                                end: roundMs(startSec + $0.2 * rate),
                                speakerId: 0
                            )
                        }
                    } else {
                        words = Self.synthesizeTimedWords(from: trimmed, startSec: startSec, endSec: startSec + duration)
                    }
                    return (trimmed, words, res2B.wallMs, "2b")
                }
                return ("", [], res2B.wallMs, "2b")
            } else if verbose {
                stderrPrint("[subdat-mac] WARNING: Cohere 2B transcription failed; falling back to Nano")
            }
        }

        let t0 = DispatchTime.now().uptimeNanoseconds
        if supportsWordTimestamps {
            do {
                let res = try engine.transcribe(samples, mode: config.mode, language: config.language, timestamps: true)
                let wallMs = Double(DispatchTime.now().uptimeNanoseconds - t0) / 1e6
                let trimmed = res.text.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty && !Engine.hasLoop(trimmed) {
                    let words: [TimedWord]
                    if !res.words.isEmpty {
                        words = res.words.map {
                            TimedWord(
                                text: $0.text,
                                start: roundMs(startSec + $0.start * rate),
                                end: roundMs(startSec + $0.end * rate),
                                speakerId: 0
                            )
                        }
                    } else {
                        words = Self.synthesizeTimedWords(from: trimmed, startSec: startSec, endSec: startSec + duration)
                    }
                    return (trimmed, words, wallMs, "nano")
                }
                return ("", [], wallMs, "nano")
            } catch {
                // Fall back to untimed transcription if alignment heads aren't available in bundle
            }
        }

        let (rawText, _) = try engine.transcribe(samples, mode: config.mode, language: config.language)
        let wallMs = Double(DispatchTime.now().uptimeNanoseconds - t0) / 1e6
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !Engine.hasLoop(trimmed) else { return ("", [], wallMs, "nano") }
        let words = Self.synthesizeTimedWords(from: trimmed, startSec: startSec, endSec: startSec + duration)
        return (trimmed, words, wallMs, "nano")
    }

    private func runLongPass(forceSlide: Bool) {
        let rate = effectivePlaybackRate
        let startSec = sampleToTimeSec(windowStartSample)
        let endSec = sampleToTimeSec(windowStartSample + Int64(longBuffer.count))
        let use2BForLong = (config.qualityMode == .full2b)

        do {
            let (text, rawWords, wallMs, passModelTier) = try transcribeLong(longBuffer, startSec: startSec, use2B: use2BForLong)
            lastActivityTime = DispatchTime.now()
            guard !text.isEmpty else { return }

            let longAudioSec = Double(longBuffer.count) / Double(Self.sampleRate)
            let filteredWords = ScriptFilter.filterWords(rawWords, language: config.language, enabled: config.scriptFilter)
            let wasFiltered = filteredWords.map(\.text) != rawWords.map(\.text)
            if filteredWords.isEmpty {
                if verbose {
                    stderrPrint(String(format: "[subdat-mac] [long] [%@] %.1fms audio=%.1fs rms_floor=%.3f [filtered] text=\"\" (dropped raw=\"%@\")",
                                       passModelTier, wallMs, longAudioSec, smoothedNoiseFloor, redactedLogText(text)))
                }
                return
            }

            let rawDeduped = stripCommittedOverlap(filteredWords)
            guard !rawDeduped.isEmpty else { return }

            // LocalAgreement-2: lock prefix words that matched previous long pass AND are >= 1.0 s behind live edge
            let lcp = Self.longestCommonNormalizedPrefix(prevLongWords, rawDeduped)
            let stableHorizon = endSec - 1.0 * rate
            var newConfirmed = 0
            while newConfirmed < lcp && rawDeduped[newConfirmed].end <= stableHorizon {
                newConfirmed += 1
            }

            // If we have enough confirmed prefix and buffer is past slideTriggerSec (or forced at maxWindowSec),
            // commit the stable prefix and slide the window cleanly on the exact word-end boundary!
            let shouldSlide = forceSlide || (Double(longBuffer.count) / Double(Self.sampleRate) >= config.slideTriggerSec && newConfirmed >= 4)
            if shouldSlide {
                let commitCount = chooseSlideCommitCount(words: rawDeduped, confirmedCount: newConfirmed, windowEndSec: endSec)
                if commitCount > 0 && commitCount < rawDeduped.count {
                    let cutSec = rawDeduped[commitCount - 1].end
                    let cutAudioSec = (cutSec - startSec) / max(0.25, rate)
                    let cutOffsetSamples = max(
                        Self.sampleRate,
                        min(longBuffer.count - Self.sampleRate, Int(cutAudioSec * Double(Self.sampleRate)))
                    )

                    if config.qualityMode == .hybrid {
                        // Hybrid mode: re-transcribe the committed slide slice with Cohere 2B for final accuracy
                        let committedSlice = Array(longBuffer[0..<cutOffsetSamples])
                        let (rawText2B, rawWords2B, wallMs2B, commitTier) = try transcribeLong(
                            committedSlice,
                            startSec: startSec,
                            use2B: true
                        )
                        lastActivityTime = DispatchTime.now()
                        let filtered2B = ScriptFilter.filterWords(rawWords2B, language: config.language, enabled: config.scriptFilter)
                        let filtered2BFlag = filtered2B.map(\.text) != rawWords2B.map(\.text)
                        if filtered2B.isEmpty {
                            if verbose && !rawText2B.isEmpty {
                                let sliceAudioSec = Double(committedSlice.count) / Double(Self.sampleRate)
                                stderrPrint(String(format: "[subdat-mac] [final] [%@] %.1fms audio=%.1fs rms_floor=%.3f [filtered] text=\"\" (dropped raw=\"%@\")",
                                                   commitTier, wallMs2B, sliceAudioSec, smoothedNoiseFloor, redactedLogText(rawText2B)))
                            }
                        } else {
                            let deduped2B = stripCommittedOverlap(filtered2B)
                            if !deduped2B.isEmpty {
                                let (committed, sim) = diarizeWords(
                                    deduped2B,
                                    audio: committedSlice,
                                    windowStartSec: startSec
                                )
                                logFinalVerbose(
                                    words: committed,
                                    sim: sim,
                                    wallMs: wallMs2B,
                                    fallbackStartSec: startSec,
                                    filtered: filtered2BFlag,
                                    modelTier: commitTier
                                )
                                emitSubtitle(
                                    confirmedWords: committed,
                                    liveWords: [],
                                    tier: "long",
                                    modelTier: commitTier,
                                    isFinal: true,
                                    latencyMs: wallMs2B,
                                    audioSec: Double(committedSlice.count) / Double(Self.sampleRate)
                                )
                                rememberCommittedTail(committed)
                            }
                        }
                    } else {
                        let (committed, sim) = diarizeWords(
                            Array(rawDeduped[0..<commitCount]),
                            audio: longBuffer,
                            windowStartSec: startSec
                        )
                        logFinalVerbose(
                            words: committed,
                            sim: sim,
                            wallMs: wallMs,
                            fallbackStartSec: startSec,
                            filtered: wasFiltered,
                            modelTier: passModelTier
                        )
                        emitSubtitle(
                            confirmedWords: committed,
                            liveWords: [],
                            tier: "long",
                            modelTier: passModelTier,
                            isFinal: true,
                            latencyMs: wallMs,
                            audioSec: max(0.0, committed.last!.end - committed.first!.start)
                        )
                        rememberCommittedTail(committed)
                    }

                    syncLiveSpeakerToConfirmed()
                    let remaining = stampSpeaker(Array(rawDeduped[commitCount...]), speakerId: lastSpeakerId)

                    // Slide longBuffer cleanly right at the committed word's end timestamp
                    longBuffer.removeFirst(cutOffsetSamples)
                    windowStartSample += Int64(cutOffsetSamples)
                    utteranceId += 1
                    prevLongWords = remaining
                    lastLongWords = remaining
                    lastLongBufferCount = longBuffer.count
                    confirmedWordCount = 0
                    lastEmittedSignature = ""

                    // Emit the live remainder under the new utteranceId
                    if !remaining.isEmpty {
                        emitSubtitle(
                            confirmedWords: [],
                            liveWords: remaining,
                            tier: "long",
                            modelTier: passModelTier,
                            isFinal: false,
                            latencyMs: wallMs,
                            audioSec: Double(longBuffer.count) / Double(Self.sampleRate)
                        )
                    }
                    return
                } else if forceSlide {
                    // Fallback quiet-cut commit if no interior word boundary was found
                    let splitIdx = findQuietestSplit(in: longBuffer)
                    let headSlice = Array(longBuffer[0..<splitIdx])
                    let tailSlice = Array(longBuffer[splitIdx...])
                    let use2BForCommit = useDefinitive2BForFinal
                    let (headText, headWords, headMs, headModelTier) = try transcribeLong(
                        headSlice,
                        startSec: startSec,
                        use2B: use2BForCommit
                    )
                    let headFiltered = ScriptFilter.filterWords(headWords, language: config.language, enabled: config.scriptFilter)
                    let headWasFiltered = headFiltered.map(\.text) != headWords.map(\.text)
                    if headFiltered.isEmpty {
                        if verbose && !headText.isEmpty {
                            let headAudioSec = Double(headSlice.count) / Double(Self.sampleRate)
                            stderrPrint(String(format: "[subdat-mac] [final] [%@] %.1fms audio=%.1fs rms_floor=%.3f [filtered] text=\"\" (dropped raw=\"%@\")",
                                               headModelTier, headMs, headAudioSec, smoothedNoiseFloor, redactedLogText(headText)))
                        }
                    } else {
                        let headDeduped = stripCommittedOverlap(headFiltered)
                        if !headDeduped.isEmpty {
                            let (deduped, sim) = diarizeWords(
                                headDeduped,
                                audio: headSlice,
                                windowStartSec: startSec
                            )
                            logFinalVerbose(
                                words: deduped,
                                sim: sim,
                                wallMs: headMs,
                                fallbackStartSec: startSec,
                                filtered: headWasFiltered,
                                modelTier: headModelTier
                            )
                            emitSubtitle(
                                confirmedWords: deduped,
                                liveWords: [],
                                tier: "long",
                                modelTier: headModelTier,
                                isFinal: true,
                                latencyMs: headMs,
                                audioSec: Double(headSlice.count) / Double(Self.sampleRate)
                            )
                            rememberCommittedTail(deduped)
                        }
                    }
                    syncLiveSpeakerToConfirmed()
                    longBuffer = tailSlice
                    windowStartSample += Int64(splitIdx)
                    utteranceId += 1
                    prevLongWords = []
                    lastLongWords = []
                    lastLongBufferCount = 0
                    confirmedWordCount = 0
                    lastEmittedSignature = ""
                    return
                }
            }

            let words = predictWordsReadOnly(rawDeduped, audio: longBuffer, windowStartSec: startSec)
            confirmedWordCount = min(max(confirmedWordCount, newConfirmed), words.count)
            prevLongWords = words
            lastLongWords = words
            lastLongBufferCount = longBuffer.count

            if verbose {
                let sep = (config.language == "zh" || config.language == "ja") ? "" : " "
                let filteredTag = wasFiltered ? " [filtered]" : ""
                let preview = config.drm ? "[redacted:drm]" : words.map(\.text).joined(separator: sep)
                stderrPrint(String(format: "[subdat-mac] [long] [%@] %.1fms audio=%.1fs rms_floor=%.3f%@ text=\"%@\"",
                                   passModelTier, wallMs, longAudioSec, smoothedNoiseFloor, filteredTag, preview))
            }

            let confirmedSlice = Array(words[0..<confirmedWordCount])
            let liveSlice = Array(words[confirmedWordCount...])
            emitSubtitle(
                confirmedWords: confirmedSlice,
                liveWords: liveSlice,
                tier: "long",
                modelTier: passModelTier,
                isFinal: false,
                latencyMs: wallMs,
                audioSec: longAudioSec
            )
        } catch {
            sendError("cohere-metal long pass failed: \(error.localizedDescription)")
        }
    }

    private func runFastTailPass() {
        let startSec = sampleToTimeSec(windowStartSample)
        let tailSamples = Int(config.tailWindowSec * Double(Self.sampleRate))
        let shortThreshold = Int((config.tailWindowSec + 1.0) * Double(Self.sampleRate))

        let tailStartOffset: Int
        let slice: [Float]
        if longBuffer.count <= shortThreshold || lastLongWords.isEmpty {
            tailStartOffset = 0
            slice = longBuffer
        } else {
            tailStartOffset = max(0, longBuffer.count - tailSamples)
            slice = Array(longBuffer[tailStartOffset...])
        }

        do {
            let rawText: String
            let wallMs: Double
            let modelTier: String

            if config.qualityMode == .full2b,
               let res2B = cohere2B.transcribe(slice, mode: config.mode, language: config.language, timestamps: false)
            {
                rawText = res2B.text
                wallMs = res2B.wallMs
                modelTier = "2b"
            } else {
                let t0 = DispatchTime.now().uptimeNanoseconds
                let (nanoText, _) = try engine.transcribe(slice, mode: config.mode, language: config.language)
                wallMs = Double(DispatchTime.now().uptimeNanoseconds - t0) / 1e6
                rawText = nanoText
                modelTier = "nano"
            }
            lastActivityTime = DispatchTime.now()

            let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, !Engine.hasLoop(trimmed) else { return }

            let sliceAudioSec = Double(slice.count) / Double(Self.sampleRate)
            let sliceStartSec = sampleToTimeSec(windowStartSample + Int64(tailStartOffset))
            let sliceEndSec = sampleToTimeSec(windowStartSample + Int64(longBuffer.count))
            let rawTailTokens = Self.tokenizeWords(trimmed)
            guard !rawTailTokens.isEmpty else { return }

            let tailTokens = ScriptFilter.filterTokens(rawTailTokens, language: config.language, enabled: config.scriptFilter)
            let wasFiltered = tailTokens != rawTailTokens
            if tailTokens.isEmpty {
                if verbose {
                    stderrPrint(String(format: "[subdat-mac] [fast] [%@] %.1fms audio=%.1fs rms_floor=%.3f [filtered] text=\"\" (dropped raw=\"%@\")",
                                       modelTier, wallMs, sliceAudioSec, smoothedNoiseFloor, redactedLogText(trimmed)))
                }
                return
            }

            if verbose {
                let sep = (config.language == "zh" || config.language == "ja") ? "" : " "
                let filteredTag = wasFiltered ? " [filtered]" : ""
                let preview = config.drm ? "[redacted:drm]" : tailTokens.joined(separator: sep)
                stderrPrint(String(format: "[subdat-mac] [fast] [%@] %.1fms audio=%.1fs rms_floor=%.3f%@ text=\"%@\"",
                                   modelTier, wallMs, sliceAudioSec, smoothedNoiseFloor, filteredTag, preview))
            }

            let spk = updateLiveSpeaker(audio: longBuffer)
            let hasMultiSpeakerLong = lastLongWords.first.map { first in
                lastLongWords.contains { $0.speakerId != first.speakerId }
            } ?? false

            if tailStartOffset == 0 || lastLongWords.isEmpty {
                // Full active utterance fits in the short chunk: progressive refinement in place!
                let dedupedTokens = stripCommittedOverlapTokens(tailTokens)
                guard !dedupedTokens.isEmpty else { return }
                var timed = Self.synthesizeTimedWords(
                    tokens: dedupedTokens,
                    startSec: startSec,
                    endSec: sliceEndSec,
                    speakerId: spk
                )
                let commonPrefix = Self.longestCommonNormalizedPrefix(lastLongWords, timed)
                if hasMultiSpeakerLong && commonPrefix > 0 {
                    for i in 0..<commonPrefix {
                        let w = timed[i]
                        timed[i] = TimedWord(text: w.text, start: w.start, end: w.end, speakerId: lastLongWords[i].speakerId)
                    }
                }
                let lockCount = min(confirmedWordCount, commonPrefix)
                emitSubtitle(
                    confirmedWords: Array(timed[0..<lockCount]),
                    liveWords: Array(timed[lockCount...]),
                    tier: "fast",
                    modelTier: modelTier,
                    isFinal: false,
                    latencyMs: wallMs,
                    audioSec: Double(slice.count) / Double(Self.sampleRate)
                )
            } else {
                // Merge the fresh short-chunk tail onto the better long-context transcript!
                let rawMerged = Self.mergeLongAndFastTail(
                    longWords: lastLongWords,
                    tailTokens: tailTokens,
                    tailStartSec: sliceStartSec,
                    tailEndSec: sliceEndSec,
                    defaultSpeakerId: spk
                )
                let merged = hasMultiSpeakerLong ? rawMerged : stampSpeaker(rawMerged, speakerId: spk)
                guard !merged.isEmpty else { return }
                let lockCount = min(confirmedWordCount, merged.count)
                emitSubtitle(
                    confirmedWords: Array(merged[0..<lockCount]),
                    liveWords: Array(merged[lockCount...]),
                    tier: "fast",
                    modelTier: modelTier,
                    isFinal: false,
                    latencyMs: wallMs,
                    audioSec: Double(slice.count) / Double(Self.sampleRate)
                )
            }
        } catch {
            sendError("cohere-metal fast pass failed: \(error.localizedDescription)")
        }
    }

    /// shortTail: never leave more than ~3 s uncommitted (no fallback to an earlier sentence end).
    private func commitStudioChunk(shortTail: Bool = false) {
        let rate = max(0.25, effectivePlaybackRate)
        let startSec = sampleToTimeSec(windowStartSample)
        let longAudioSec = Double(longBuffer.count) / Double(Self.sampleRate)

        do {
            let (rawText, rawWords, wallMs, modelTier) = try transcribeLong(
                longBuffer,
                startSec: startSec,
                use2B: useDefinitive2BForFinal
            )
            lastActivityTime = DispatchTime.now()

            let filteredWords = ScriptFilter.filterWords(rawWords, language: config.language, enabled: config.scriptFilter)
            let wasFiltered = filteredWords.map(\.text) != rawWords.map(\.text)
            if filteredWords.isEmpty {
                if verbose && !rawText.isEmpty {
                    stderrPrint(String(format: "[subdat-mac] [final] [%@] %.1fms audio=%.1fs rms_floor=%.3f [filtered] text=\"\" (dropped raw=\"%@\")",
                                       modelTier, wallMs, longAudioSec, smoothedNoiseFloor, redactedLogText(rawText)))
                }
                let splitIdx = findQuietestSplit(in: longBuffer)
                longBuffer = Array(longBuffer[splitIdx...])
                windowStartSample += Int64(splitIdx)
                trailingSilentSamples = min(trailingSilentSamples, longBuffer.count)
                prevLongWords = []
                lastLongWords = []
                lastLongBufferCount = 0
                confirmedWordCount = 0
                lastEmittedSignature = ""
                return
            }

            let deduped = stripCommittedOverlap(filteredWords)
            if deduped.isEmpty {
                let splitIdx = findQuietestSplit(in: longBuffer)
                longBuffer = Array(longBuffer[splitIdx...])
                windowStartSample += Int64(splitIdx)
                trailingSilentSamples = min(trailingSilentSamples, longBuffer.count)
                prevLongWords = []
                lastLongWords = []
                lastLongBufferCount = 0
                confirmedWordCount = 0
                lastEmittedSignature = ""
                return
            }

            let commitCount = chooseStudioCommitCount(words: deduped, startSec: startSec, audioSec: longAudioSec, shortTail: shortTail)
            if commitCount > 0 && commitCount < deduped.count {
                let cutWord = deduped[commitCount - 1]
                let cutAudioSec = (cutWord.end - startSec) / rate
                let cutOffsetSamples = max(
                    Self.sampleRate,
                    min(longBuffer.count - Self.sampleRate, Int(cutAudioSec * Double(Self.sampleRate)))
                )

                let (committed, sim) = diarizeWords(
                    Array(deduped[0..<commitCount]),
                    audio: longBuffer,
                    windowStartSec: startSec
                )
                logFinalVerbose(
                    words: committed,
                    sim: sim,
                    wallMs: wallMs,
                    fallbackStartSec: startSec,
                    filtered: wasFiltered,
                    modelTier: modelTier
                )
                emitSubtitle(
                    confirmedWords: committed,
                    liveWords: [],
                    tier: "studio",
                    modelTier: modelTier,
                    isFinal: true,
                    latencyMs: wallMs,
                    audioSec: Double(cutOffsetSamples) / Double(Self.sampleRate)
                )
                // Cut at the committed words' end, so the tail shares no audio with them:
                // stripping its first words against them only deletes real repeats at the
                // sentence ends cuts prefer ("...for a change." / "Change is good" lost "Change").
                lastCommittedTail.removeAll(keepingCapacity: false)
                syncLiveSpeakerToConfirmed()

                gate.slidePrefix(cutOffsetSamples)
                utteranceId += 1
                prevLongWords = []
                lastLongWords = []
                lastLongBufferCount = 0
                confirmedWordCount = 0
                lastEmittedSignature = ""
                return
            }

            // Fallback: no interior word boundary left a clean 1.5–3.0 s tail; split at quietest point
            let splitIdx = findQuietestSplit(in: longBuffer)
            let headSlice = Array(longBuffer[0..<splitIdx])
            let tailSlice = Array(longBuffer[splitIdx...])
            let (headText, headWords, headMs, headModelTier) = try transcribeLong(
                headSlice,
                startSec: startSec,
                use2B: useDefinitive2BForFinal
            )
            lastActivityTime = DispatchTime.now()
            let headFiltered = ScriptFilter.filterWords(headWords, language: config.language, enabled: config.scriptFilter)
            let headWasFiltered = headFiltered.map(\.text) != headWords.map(\.text)
            if headFiltered.isEmpty {
                if verbose && !headText.isEmpty {
                    let headAudioSec = Double(headSlice.count) / Double(Self.sampleRate)
                    stderrPrint(String(format: "[subdat-mac] [final] [%@] %.1fms audio=%.1fs rms_floor=%.3f [filtered] text=\"\" (dropped raw=\"%@\")",
                                       headModelTier, headMs, headAudioSec, smoothedNoiseFloor, redactedLogText(headText)))
                }
            } else {
                let headDeduped = stripCommittedOverlap(headFiltered)
                if !headDeduped.isEmpty {
                    let (committed, sim) = diarizeWords(
                        headDeduped,
                        audio: headSlice,
                        windowStartSec: startSec
                    )
                    logFinalVerbose(
                        words: committed,
                        sim: sim,
                        wallMs: headMs,
                        fallbackStartSec: startSec,
                        filtered: headWasFiltered,
                        modelTier: headModelTier
                    )
                    emitSubtitle(
                        confirmedWords: committed,
                        liveWords: [],
                        tier: "studio",
                        modelTier: headModelTier,
                        isFinal: true,
                        latencyMs: headMs,
                        audioSec: Double(headSlice.count) / Double(Self.sampleRate)
                    )
                    rememberCommittedTail(committed)
                }
            }
            syncLiveSpeakerToConfirmed()
            longBuffer = tailSlice
            windowStartSample += Int64(splitIdx)
            utteranceId += 1
            trailingSilentSamples = min(trailingSilentSamples, longBuffer.count)
            prevLongWords = []
            lastLongWords = []
            lastLongBufferCount = 0
            confirmedWordCount = 0
            lastEmittedSignature = ""
        } catch {
            sendError("cohere-metal studio pass failed: \(error.localizedDescription)")
        }
    }

    private func commitPause(trimTrailingSilence: Bool) {
        let startSec = sampleToTimeSec(windowStartSample)
        let slice = gate.pauseCommitSlice(trimTrailingSilence: trimTrailingSilence)

        let use2BForCommit = useDefinitive2BForFinal
        let emitTier = config.studioMode ? "studio" : "long"

        do {
            let (rawText, rawWords, wallMs, modelTier) = try transcribeLong(slice, startSec: startSec, use2B: use2BForCommit)
            lastActivityTime = DispatchTime.now()
            let filteredWords = ScriptFilter.filterWords(rawWords, language: config.language, enabled: config.scriptFilter)
            let wasFiltered = filteredWords.map(\.text) != rawWords.map(\.text)
            if filteredWords.isEmpty {
                if verbose && !rawText.isEmpty {
                    let sliceAudioSec = Double(slice.count) / Double(Self.sampleRate)
                    stderrPrint(String(format: "[subdat-mac] [final] [%@] %.1fms audio=%.1fs rms_floor=%.3f [filtered] text=\"\" (dropped raw=\"%@\")",
                                       modelTier, wallMs, sliceAudioSec, smoothedNoiseFloor, redactedLogText(rawText)))
                }
            } else {
                let deduped = stripCommittedOverlap(filteredWords)
                if !deduped.isEmpty {
                    let (words, sim) = diarizeWords(deduped, audio: slice, windowStartSec: startSec)
                    logFinalVerbose(
                        words: words,
                        sim: sim,
                        wallMs: wallMs,
                        fallbackStartSec: startSec,
                        filtered: wasFiltered,
                        modelTier: modelTier
                    )
                    emitSubtitle(
                        confirmedWords: words,
                        liveWords: [],
                        tier: emitTier,
                        modelTier: modelTier,
                        isFinal: true,
                        latencyMs: wallMs,
                        audioSec: Double(slice.count) / Double(Self.sampleRate)
                    )
                }
            }
        } catch {
            sendError("cohere-metal final pass failed: \(error.localizedDescription)")
        }

        resetWindow(incrementId: true, resetTimeline: false)
        // The whole window was committed, so the next window shares no audio with it:
        // stripping its first words against this tail only deletes real repeats
        // ("...say no?" / "No, I said maybe." lost the second "No").
        lastCommittedTail.removeAll(keepingCapacity: false)
    }

    private func redactedLogText(_ text: String) -> String {
        config.drm ? "[redacted:drm]" : text
    }

    private func logFinalVerbose(
        words: [TimedWord],
        sim: Float?,
        wallMs: Double,
        fallbackStartSec: Double,
        filtered: Bool,
        modelTier: String
    ) {
        guard verbose, !words.isEmpty else { return }
        let sep = (config.language == "zh" || config.language == "ja") ? "" : " "
        let fullText = config.drm ? "[redacted:drm]" : words.map(\.text).joined(separator: sep)
        let spk = words.last?.speakerId ?? 0
        let simStr = sim.map { String(format: "%.2f", $0) } ?? "n/a"
        let s0 = words.first?.start ?? fallbackStartSec
        let s1 = words.last?.end ?? s0
        let filteredTag = filtered ? " [filtered]" : ""
        stderrPrint(String(format: "[subdat-mac] [final] [%@] spk=%d sim=%@ %.1fms %.1fs->%.1fs%@ text=\"%@\"",
                           modelTier, spk, simStr, wallMs, s0, s1, filteredTag, fullText))
    }

    // MARK: - Speaker diarization (read-only live prediction + finalized authoritative review)

    private static let minLiveDiarSamples = 7200         // 0.45 s at 16 kHz (read-only live predict)
    private static let liveDiarThrottleSamples = 6400    // 400 ms at 16 kHz
    private static let liveDiarTailSamples = 32000       // 2.00 s at 16 kHz
    private static let liveDiarImmediateSamples = 24000  // 1.50 s at 16 kHz
    private static let liveDiarImmediateSim: Float = 0.58
    private static let maxLiveDiarWindowSamples = 160000 // 10.0 s single Pyannote window at 16 kHz

    private func syncLiveSpeakerToConfirmed() {
        liveSpeakerId = lastSpeakerId
        pendingLiveSpeakerId = nil
        pendingLiveSpeakerVotes = 0
        lastLiveDiarSampleCount = 0
    }

    private func stampSpeaker(_ words: [TimedWord], speakerId: Int) -> [TimedWord] {
        words.map { TimedWord(text: $0.text, start: $0.start, end: $0.end, speakerId: speakerId) }
    }

    private static func endsSentence(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: CharacterSet(charactersIn: "\"'”’)]"))
        guard let last = trimmed.last else { return false }
        return ".?!。？！".contains(last)
    }

    private static func makeWordSpan(
        _ word: TimedWord,
        relativeTo windowStartSec: Double,
        maxAudioSec: Double,
        rate: Double,
        defaultSpeakerId: Int
    ) -> subdat_word_span {
        let relStart = max(0.0, min(maxAudioSec, (word.start - windowStartSec) / rate))
        let relEnd = max(relStart, min(maxAudioSec, (word.end - windowStartSec) / rate))
        let flags = endsSentence(word.text) ? Int32(SUBDAT_WORD_FLAG_SENTENCE_END) : 0
        return subdat_word_span(
            start_sec: relStart,
            end_sec: relEnd,
            flags: flags,
            speaker_id: Int32(defaultSpeakerId)
        )
    }

    private func preservedEarlierSpeaker(for word: TimedWord, at index: Int, fallback: Int) -> Int {
        let norm = Self.normalizeWord(word.text)
        if index < lastLongWords.count {
            let prev = lastLongWords[index]
            if !norm.isEmpty && norm == Self.normalizeWord(prev.text) {
                return prev.speakerId
            }
            if abs(prev.start - word.start) <= 0.35 {
                return prev.speakerId
            }
        }
        var bestSpeaker: Int?
        var bestDist = 0.5
        for prev in lastLongWords {
            let dist = abs(prev.start - word.start)
            if dist <= bestDist && (norm.isEmpty || norm == Self.normalizeWord(prev.text)) {
                bestDist = dist
                bestSpeaker = prev.speakerId
            }
        }
        return bestSpeaker ?? fallback
    }

    private func updateLiveSpeaker(audio: [Float]) -> Int {
        guard config.diarization, let ds = diarizerSession, audio.count >= Self.minLiveDiarSamples else {
            return liveSpeakerId
        }
        if lastLiveDiarSampleCount != 0 &&
            audio.count >= lastLiveDiarSampleCount &&
            (audio.count - lastLiveDiarSampleCount) < Self.liveDiarThrottleSamples
        {
            return liveSpeakerId
        }
        lastLiveDiarSampleCount = audio.count

        let len = min(audio.count, Self.liveDiarTailSamples)
        let startIdx = audio.count - len
        var sim: Float = 0
        let predicted = audio.withUnsafeBufferPointer { buf -> Int in
            guard let base = buf.baseAddress else { return liveSpeakerId }
            return Int(subdat_diarizer_predict(ds, base.advanced(by: startIdx), len, Int32(liveSpeakerId), &sim))
        }

        let oldSpeakerId = liveSpeakerId
        if predicted == liveSpeakerId {
            pendingLiveSpeakerId = nil
            pendingLiveSpeakerVotes = 0
        } else if audio.count >= Self.liveDiarImmediateSamples && sim >= Self.liveDiarImmediateSim {
            liveSpeakerId = predicted
            pendingLiveSpeakerId = nil
            pendingLiveSpeakerVotes = 0
        } else if pendingLiveSpeakerId == predicted {
            pendingLiveSpeakerVotes += 1
            if pendingLiveSpeakerVotes >= 2 {
                liveSpeakerId = predicted
                pendingLiveSpeakerId = nil
                pendingLiveSpeakerVotes = 0
            }
        } else {
            pendingLiveSpeakerId = predicted
            pendingLiveSpeakerVotes = 1
        }

        if verbose && liveSpeakerId != oldSpeakerId {
            stderrPrint(String(format: "[subdat-mac] [live-diar] spk=%d->%d sim=%.2f audio=%.1fs",
                               oldSpeakerId, liveSpeakerId, sim, Double(audio.count) / Double(Self.sampleRate)))
        }
        return liveSpeakerId
    }

    private func predictWordsReadOnly(_ words: [TimedWord], audio: [Float], windowStartSec: Double) -> [TimedWord] {
        guard !words.isEmpty else { return [] }
        guard config.diarization, let ds = diarizerSession, audio.count >= Self.minLiveDiarSamples else {
            return stampSpeaker(words, speakerId: liveSpeakerId)
        }

        let rate = max(0.25, effectivePlaybackRate)
        let sliced = audio.count > Self.maxLiveDiarWindowSamples
        let tailStart = sliced ? (audio.count - Self.maxLiveDiarWindowSamples) : 0
        let tailCount = audio.count - tailStart
        let tailStartSec = windowStartSec + (Double(tailStart) / Double(Self.sampleRate)) * rate
        let tailAudioSec = Double(tailCount) / Double(Self.sampleRate)

        var stamped: [TimedWord] = []
        stamped.reserveCapacity(words.count)
        var tailIndices: [Int] = []
        var tailSpans: [subdat_word_span] = []
        tailIndices.reserveCapacity(words.count)
        tailSpans.reserveCapacity(words.count)

        var prevPrefixSpeaker = lastSpeakerId
        for (i, w) in words.enumerated() {
            if sliced && w.end <= tailStartSec {
                let spk = preservedEarlierSpeaker(for: w, at: i, fallback: prevPrefixSpeaker)
                prevPrefixSpeaker = spk
                stamped.append(TimedWord(text: w.text, start: w.start, end: w.end, speakerId: spk))
            } else {
                tailIndices.append(i)
                tailSpans.append(Self.makeWordSpan(
                    w,
                    relativeTo: tailStartSec,
                    maxAudioSec: tailAudioSec,
                    rate: rate,
                    defaultSpeakerId: lastSpeakerId
                ))
                stamped.append(TimedWord(text: w.text, start: w.start, end: w.end, speakerId: lastSpeakerId))
            }
        }

        var outSim: Float = 0
        if !tailSpans.isEmpty {
            let rc = audio.withUnsafeBufferPointer { audioBuf in
                tailSpans.withUnsafeMutableBufferPointer { spanBuf in
                    guard let base = audioBuf.baseAddress, let spanBase = spanBuf.baseAddress else {
                        return Int32(-1)
                    }
                    return subdat_diarizer_diarize_words(
                        ds,
                        base.advanced(by: tailStart),
                        tailCount,
                        spanBase,
                        spanBuf.count,
                        1,
                        &outSim
                    )
                }
            }
            if rc == 0 {
                for (k, wordIdx) in tailIndices.enumerated() {
                    let w = words[wordIdx]
                    stamped[wordIdx] = TimedWord(
                        text: w.text,
                        start: w.start,
                        end: w.end,
                        speakerId: Int(tailSpans[k].speaker_id)
                    )
                }
            }
        }

        let oldLive = liveSpeakerId
        liveSpeakerId = stamped.last?.speakerId ?? liveSpeakerId
        pendingLiveSpeakerId = nil
        pendingLiveSpeakerVotes = 0
        lastLiveDiarSampleCount = audio.count
        if verbose && liveSpeakerId != oldLive {
            stderrPrint(String(format: "[subdat-mac] [live-diar] spk=%d->%d sim=%.2f audio=%.1fs",
                               oldLive, liveSpeakerId, outSim, Double(audio.count) / Double(Self.sampleRate)))
        }
        return stamped
    }

    private func diarizeWords(_ words: [TimedWord], audio: [Float], windowStartSec: Double) -> (words: [TimedWord], sim: Float?) {
        guard config.diarization, let ds = diarizerSession, !words.isEmpty, !audio.isEmpty else {
            return (stampSpeaker(words, speakerId: lastSpeakerId), nil)
        }

        let rate = max(0.25, effectivePlaybackRate)
        let audioSec = Double(audio.count) / Double(Self.sampleRate)

        // Prepend trailing lookback audio from the previous contiguous chunk (if within 3.5 s)
        // so Pyannote Segmentation 3.0 has boundary context for short opening turns.
        let useLookback: Bool
        if !diarLookbackPcm.isEmpty,
           diarLookbackSpeakerId >= 0,
           let prevEnd = diarLookbackEndSec,
           abs(windowStartSec - prevEnd) <= 3.5 {
            useLookback = true
        } else {
            useLookback = false
        }

        let ctxSamples = useLookback ? diarLookbackPcm.count : 0
        let ctxSec = Double(ctxSamples) / Double(Self.sampleRate)
        let ctxSpeakerId: Int32 = useLookback ? Int32(diarLookbackSpeakerId) : -1

        var spans = words.map { w -> subdat_word_span in
            var sp = Self.makeWordSpan(
                w,
                relativeTo: windowStartSec,
                maxAudioSec: audioSec,
                rate: rate,
                defaultSpeakerId: lastSpeakerId
            )
            sp.start_sec += ctxSec
            sp.end_sec += ctxSec
            return sp
        }

        var outSim: Float = 0
        let rc: Int32
        if useLookback {
            var combined = [Float]()
            combined.reserveCapacity(ctxSamples + audio.count)
            combined.append(contentsOf: diarLookbackPcm)
            combined.append(contentsOf: audio)
            rc = combined.withUnsafeBufferPointer { audioBuf in
                spans.withUnsafeMutableBufferPointer { spanBuf in
                    guard let base = audioBuf.baseAddress, let spanBase = spanBuf.baseAddress else {
                        return Int32(-1)
                    }
                    return subdat_diarizer_diarize_words_with_context(
                        ds,
                        base,
                        combined.count,
                        ctxSamples,
                        ctxSpeakerId,
                        spanBase,
                        spanBuf.count,
                        0,
                        &outSim
                    )
                }
            }
        } else {
            rc = audio.withUnsafeBufferPointer { audioBuf in
                spans.withUnsafeMutableBufferPointer { spanBuf in
                    guard let base = audioBuf.baseAddress, let spanBase = spanBuf.baseAddress else {
                        return Int32(-1)
                    }
                    return subdat_diarizer_diarize_words(
                        ds,
                        base,
                        audio.count,
                        spanBase,
                        spanBuf.count,
                        0,
                        &outSim
                    )
                }
            }
        }

        guard rc == 0 else {
            return (stampSpeaker(words, speakerId: lastSpeakerId), nil)
        }

        var stamped: [TimedWord] = []
        stamped.reserveCapacity(words.count)
        for (i, w) in words.enumerated() {
            stamped.append(TimedWord(text: w.text, start: w.start, end: w.end, speakerId: Int(spans[i].speaker_id)))
        }

        lastSpeakerId = stamped.last?.speakerId ?? lastSpeakerId
        let keepCount = min(audio.count, Self.diarLookbackMaxSamples)
        if keepCount > 0 {
            diarLookbackPcm = Array(audio[(audio.count - keepCount)...])
            diarLookbackEndSec = windowStartSec + audioSec * rate
            diarLookbackSpeakerId = lastSpeakerId
        }
        syncLiveSpeakerToConfirmed()
        return (stamped, outSim)
    }

    // MARK: - Classic streaming merge & agreement helpers

    static func normalizeWord(_ word: String) -> String {
        let filtered = word.lowercased().unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }
        return String(String.UnicodeScalarView(filtered))
    }

    static func tokenizeWords(_ text: String) -> [String] {
        text.split(whereSeparator: { $0.isWhitespace }).map(String.init)
    }

    static func longestCommonNormalizedPrefix(_ a: [TimedWord], _ b: [TimedWord]) -> Int {
        let limit = min(a.count, b.count)
        var i = 0
        while i < limit {
            let na = normalizeWord(a[i].text)
            let nb = normalizeWord(b[i].text)
            if na.isEmpty || nb.isEmpty || na != nb { break }
            i += 1
        }
        return i
    }

    /// Classic suffix/prefix word-overlap merger: anchors the fast short-chunk tail onto
    /// the high-accuracy long-context transcript while allowing the last 1-2 boundary words
    /// of the long pass to be refined by the fresher audio context.
    static func mergeLongAndFastTail(
        longWords: [TimedWord],
        tailTokens: [String],
        tailStartSec: Double,
        tailEndSec: Double,
        defaultSpeakerId: Int = 0
    ) -> [TimedWord] {
        guard !longWords.isEmpty else {
            return synthesizeTimedWords(
                tokens: tailTokens,
                startSec: tailStartSec,
                endSec: tailEndSec,
                speakerId: defaultSpeakerId
            )
        }

        let normLong = longWords.map { normalizeWord($0.text) }
        let normTail = tailTokens.map { normalizeWord($0) }

        // Only search the portion of longWords near/after tailStartSec - 1.5s
        let searchStartIdx = longWords.firstIndex(where: { $0.end >= tailStartSec - 1.5 }) ?? max(0, longWords.count - 16)

        // Try longest contiguous overlap (min 2 words, then fallback to 1 word near very end)
        var bestLongIdx: Int?
        var bestTailIdx: Int?
        var bestMatchLen = 0

        for li in searchStartIdx..<longWords.count {
            for ti in 0..<min(normTail.count, 10) {
                var k = 0
                while li + k < normLong.count && ti + k < normTail.count {
                    let a = normLong[li + k]
                    let b = normTail[ti + k]
                    if a.isEmpty || b.isEmpty || a != b { break }
                    k += 1
                }
                if k >= 2 && (k > bestMatchLen || (k == bestMatchLen && li > (bestLongIdx ?? -1))) {
                    bestMatchLen = k
                    bestLongIdx = li
                    bestTailIdx = ti
                }
            }
        }

        if let li = bestLongIdx, let ti = bestTailIdx {
            // Keep accurate long-context words up to the matched anchor, then splice fresh tail
            let prefix = Array(longWords[0..<(li + bestMatchLen)])
            let freshStart = ti + bestMatchLen
            if freshStart >= tailTokens.count {
                return prefix
            }
            let freshTokens = Array(tailTokens[freshStart...])
            let freshStartSec = prefix.last?.end ?? tailStartSec
            let freshTimed = synthesizeTimedWords(
                tokens: freshTokens,
                startSec: min(freshStartSec, tailEndSec),
                endSec: tailEndSec,
                speakerId: defaultSpeakerId
            )
            return prefix + freshTimed
        }

        // Single-word fallback at the very end (within last 3 words of longWords)
        let singleStart = max(searchStartIdx, longWords.count - 3)
        for li in stride(from: longWords.count - 1, through: singleStart, by: -1) {
            if normLong[li].isEmpty { continue }
            for ti in 0..<min(normTail.count, 6) {
                if normLong[li] == normTail[ti] {
                    let prefix = Array(longWords[0...li])
                    let freshTokens = Array(tailTokens[(ti + 1)...])
                    if freshTokens.isEmpty { return prefix }
                    let freshTimed = synthesizeTimedWords(
                        tokens: freshTokens,
                        startSec: min(prefix.last!.end, tailEndSec),
                        endSec: tailEndSec,
                        speakerId: defaultSpeakerId
                    )
                    return prefix + freshTimed
                }
            }
        }

        // Timestamp-based fallback: keep longWords ending before tailStartSec, append tailTokens
        let cutoff = longWords.filter { $0.end <= tailStartSec + 0.15 }
        let appended = synthesizeTimedWords(
            tokens: tailTokens,
            startSec: tailStartSec,
            endSec: tailEndSec,
            speakerId: defaultSpeakerId
        )
        return cutoff + appended
    }

    private func chooseStudioCommitCount(words: [TimedWord], startSec: Double, audioSec: Double, shortTail: Bool) -> Int {
        guard words.count >= 2 else { return 0 }
        let rate = max(0.25, effectivePlaybackRate)
        let minTailSec = 1.5
        let maxTailSec = 3.0
        let minHeadSec = 1.0

        // 1. Prefer the latest sentence boundary (.?!) leaving a 1.5–3.0 s tail
        for i in stride(from: words.count - 2, through: 0, by: -1) {
            let wordEndAudioSec = (words[i].end - startSec) / rate
            let tailSec = audioSec - wordEndAudioSec
            if wordEndAudioSec >= minHeadSec && tailSec >= minTailSec && tailSec <= maxTailSec && Self.endsSentence(words[i].text) {
                return i + 1
            }
        }

        // 1b. Else the latest sentence boundary leaving any tail >= 1.5 s: a mid-sentence cut
        //     leaves a lone fragment that recognizes badly (e.g. "...un po' di" | "più" -> "Ciao!")
        //     (shortTail: the fragment is continued by the next top-up, and a long tail would
        //     still be uncommitted when playback reaches it)
        for i in stride(from: words.count - 2, through: 0, by: -1) where !shortTail {
            let wordEndAudioSec = (words[i].end - startSec) / rate
            if wordEndAudioSec >= minHeadSec && audioSec - wordEndAudioSec >= minTailSec && Self.endsSentence(words[i].text) {
                return i + 1
            }
        }

        // 2. Otherwise pick the latest word boundary leaving a 1.5–3.0 s tail
        for i in stride(from: words.count - 2, through: 0, by: -1) {
            let wordEndAudioSec = (words[i].end - startSec) / rate
            let tailSec = audioSec - wordEndAudioSec
            if wordEndAudioSec >= minHeadSec && tailSec >= minTailSec && tailSec <= maxTailSec {
                return i + 1
            }
        }

        return 0
    }

    private func chooseSlideCommitCount(words: [TimedWord], confirmedCount: Int, windowEndSec: Double) -> Int {
        let cap = min(words.count - 1, max(confirmedCount, 0))
        if cap > 0 {
            // Prefer committing right at a sentence boundary (.?!) among confirmed words
            for i in stride(from: cap - 1, through: max(0, cap - 10), by: -1) {
                if let last = words[i].text.last, ".?!".contains(last) {
                    return i + 1
                }
            }
            return cap
        }
        // Fallback when speaker never paused and agreement didn't lock: commit words older than 4 s
        let cutoffSec = windowEndSec - 4.0 * effectivePlaybackRate
        var count = 0
        while count < words.count - 1 && words[count].end <= cutoffSec {
            count += 1
        }
        return count
    }

    private func rememberCommittedTail(_ words: [TimedWord]) {
        let norms = words.map { Self.normalizeWord($0.text) }.filter { !$0.isEmpty }
        lastCommittedTail = Array(norms.suffix(6))
    }

    private func stripCommittedOverlap(_ words: [TimedWord]) -> [TimedWord] {
        guard !lastCommittedTail.isEmpty, !words.isEmpty else { return words }
        let norms = words.map { Self.normalizeWord($0.text) }
        let maxOverlap = min(lastCommittedTail.count, norms.count)
        for k in stride(from: maxOverlap, through: 1, by: -1) {
            let tailSlice = Array(lastCommittedTail.suffix(k))
            let headSlice = Array(norms.prefix(k))
            if tailSlice == headSlice {
                return Array(words[k...])
            }
        }
        return words
    }

    private func stripCommittedOverlapTokens(_ tokens: [String]) -> [String] {
        guard !lastCommittedTail.isEmpty, !tokens.isEmpty else { return tokens }
        let norms = tokens.map { Self.normalizeWord($0) }
        let maxOverlap = min(lastCommittedTail.count, norms.count)
        for k in stride(from: maxOverlap, through: 1, by: -1) {
            if Array(lastCommittedTail.suffix(k)) == Array(norms.prefix(k)) {
                return Array(tokens[k...])
            }
        }
        return tokens
    }

    static func synthesizeTimedWords(from text: String, startSec: Double, endSec: Double, speakerId: Int = 0) -> [TimedWord] {
        let tokens = tokenizeWords(text)
        if tokens.isEmpty {
            return text.isEmpty ? [] : [TimedWord(text: text, start: roundMs(startSec), end: roundMs(max(startSec + 0.1, endSec)), speakerId: speakerId)]
        }
        return synthesizeTimedWords(tokens: tokens, startSec: startSec, endSec: endSec, speakerId: speakerId)
    }

    static func synthesizeTimedWords(tokens: [String], startSec: Double, endSec: Double, speakerId: Int = 0) -> [TimedWord] {
        guard !tokens.isEmpty else { return [] }
        let dur = max(0.1, endSec - startSec)
        let step = dur / Double(tokens.count)
        return tokens.enumerated().map { idx, tok in
            let s = roundMs(startSec + Double(idx) * step)
            let e = roundMs(startSec + Double(idx + 1) * step)
            return TimedWord(text: tok, start: s, end: max(s + 0.01, e), speakerId: speakerId)
        }
    }

    private func findQuietestSplit(in samples: [Float]) -> Int {
        let searchSamples = min(samples.count / 2, Int(2.5 * Double(Self.sampleRate)))
        let win = Self.sampleRate / 10 // 100 ms
        let start = max(Self.sampleRate, samples.count - searchSamples)
        let end = max(start, samples.count - win)

        var bestPos = end
        var bestEnergy = Float.greatestFiniteMagnitude
        var pos = start
        while pos <= end {
            var energy: Float = 0
            for i in pos..<(pos + win) {
                let s = samples[i]
                energy += s * s
            }
            if energy < bestEnergy {
                bestEnergy = energy
                bestPos = pos + win / 2
            }
            pos += win / 2
        }
        return bestPos
    }

    private func emitSubtitle(
        confirmedWords: [TimedWord],
        liveWords: [TimedWord],
        tier: String,
        modelTier: String,
        isFinal: Bool,
        latencyMs: Double,
        audioSec: Double
    ) {
        let sep = (config.language == "zh" || config.language == "ja") ? "" : " "
        let confirmedText = confirmedWords.map(\.text).joined(separator: sep)
        let liveText = liveWords.map(\.text).joined(separator: sep)
        let allWords = confirmedWords + liveWords
        let fullText = [confirmedText, liveText].filter { !$0.isEmpty }.joined(separator: sep)
        guard !fullText.isEmpty else { return }

        let speakerId = allWords.last?.speakerId ?? 0
        let speakerSig = allWords.map { String($0.speakerId) }.joined(separator: ",")
        let signature = "\(utteranceId)|\(tier)|\(modelTier)|\(isFinal)|\(speakerId)|\(speakerSig)|\(confirmedText)|\(liveText)"
        if !isFinal && signature == lastEmittedSignature { return }
        lastEmittedSignature = signature

        let startSec = allWords.first?.start ?? sampleToTimeSec(windowStartSample)
        let endSec = allWords.last?.end ?? (startSec + audioSec * effectivePlaybackRate)

        var payload: [String: Any] = [
            "type": "subtitle",
            "id": utteranceId,
            "speakerId": speakerId,
            "confirmedText": confirmedText,
            "liveText": liveText,
            "text": fullText,
            "tier": tier,
            "modelTier": modelTier,
            "isFinal": isFinal,
            "startSec": roundMs(startSec),
            "endSec": roundMs(max(startSec, endSec)),
            "latencyMs": (latencyMs * 10).rounded() / 10,
            "audioSec": (audioSec * 100).rounded() / 100,
        ]

        if isFinal || tier == "long" {
            payload["words"] = allWords.map { w -> [String: Any] in
                [
                    "text": w.text,
                    "start": roundMs(w.start),
                    "end": roundMs(w.end),
                    "speakerId": w.speakerId,
                ]
            }
        }

        sendJSON(payload)
    }

    private func resetWindow(incrementId: Bool, resetTimeline: Bool, resetSpeakers: Bool = false) {
        gate.resetWindow()
        samplesSinceFastInfer = 0
        samplesSinceLongInfer = 0
        lastLongBufferCount = 0
        prevLongWords.removeAll(keepingCapacity: true)
        lastLongWords.removeAll(keepingCapacity: true)
        confirmedWordCount = 0
        lastEmittedSignature = ""
        if incrementId {
            utteranceId += 1
        }
        if resetTimeline {
            totalSamplesReceived = 0
            windowStartSample = 0
            lastCommittedTail.removeAll(keepingCapacity: false)
            clearDiarLookback()
            mediaBaseTimeSec = nil
            mediaBaseSample = 0
            playbackRate = 1.0
            isPaused = false
            isMuted = false
            if resetSpeakers {
                lastSpeakerId = 0
                if let ds = diarizerSession {
                    subdat_diarizer_session_reset(ds)
                }
            }
            gate.resetVad()
        }
        syncLiveSpeakerToConfirmed()
    }

    private func sendError(_ message: String) {
        sendJSON(["type": "error", "message": message])
    }

    private func sendJSON(_ dict: [String: Any]) {
        guard !closed,
              let data = try? JSONSerialization.data(withJSONObject: dict),
              let text = String(data: data, encoding: .utf8)
        else { return }
        conn.sendText(text)
    }
}

private func roundMs(_ seconds: Double) -> Double {
    (seconds * 1000.0).rounded() / 1000.0
}
