import Foundation

/// Stateful voice activity / energy gate and utterance window buffer for streaming ASR.
public struct AudioGate: Sendable {
    public struct Config: Sendable {
        public var sampleRate: Int
        public var silenceThreshold: Float
        public var silenceCommitMs: Int
        public var studioMode: Bool
        public var studioBufferPauseMs: Int
        public var minUtteranceSamples: Int
        public var studioMinUtteranceSamples: Int

        public init(
            sampleRate: Int = 16000,
            silenceThreshold: Float = 0.008,
            silenceCommitMs: Int = 650,
            studioMode: Bool = false,
            studioBufferPauseMs: Int = 2000,
            minUtteranceSamples: Int = 4800,
            studioMinUtteranceSamples: Int = 6400
        ) {
            self.sampleRate = sampleRate
            self.silenceThreshold = silenceThreshold
            self.silenceCommitMs = silenceCommitMs
            self.studioMode = studioMode
            self.studioBufferPauseMs = studioBufferPauseMs
            self.minUtteranceSamples = minUtteranceSamples
            self.studioMinUtteranceSamples = studioMinUtteranceSamples
        }
    }

    public enum IngestOutcome: Sendable, Equatable {
        case droppedLeadingSilence
        case buffered(isSilent: Bool, activeSpeech: Bool)
        case shouldCommitPause(trimTrailingSilence: Bool)
        case shouldCommitStudioChunk
    }

    private static let rmsHistoryCapacity = 50 // ~5 s at 100 ms frames
    private static let highPassCutoffHz: Float = 300.0

    public var config: Config
    public var buffer: [Float] = []
    public var windowStartSample: Int64 = 0
    public var trailingSilentSamples: Int = 0
    public private(set) var smoothedNoiseFloor: Float = 0
    public private(set) var effectiveThreshold: Float = 0.008
    public private(set) var consecutiveSpeechFrames: Int = 0

    private var rmsHistory: [Float] = []
    private var rmsHistoryIndex = 0
    private var hasNoiseFloorEstimate = false
    private var hpPrevIn: Float = 0
    private var hpPrevOut: Float = 0
    private var preRoll: [Float] = []

    private var preRollCapacity: Int {
        (config.sampleRate * 3) / 10
    }

    public init(config: Config = Config(), initialCapacity: Int = 16000 * 24) {
        self.config = config
        self.effectiveThreshold = config.silenceThreshold
        self.buffer.reserveCapacity(initialCapacity)
        self.rmsHistory.reserveCapacity(Self.rmsHistoryCapacity)
        self.preRoll.reserveCapacity((config.sampleRate * 3) / 10)
    }

    private mutating func updateAdaptiveThreshold(rms: Float) -> Float {
        if rmsHistory.count < Self.rmsHistoryCapacity {
            rmsHistory.append(rms)
        } else {
            rmsHistory[rmsHistoryIndex] = rms
            rmsHistoryIndex = (rmsHistoryIndex + 1) % Self.rmsHistoryCapacity
        }

        let noiseFloor: Float
        if rmsHistory.count >= 8 {
            let sorted = rmsHistory.sorted()
            let p20Index = Int(Float(sorted.count - 1) * 0.20)
            let p20 = sorted[p20Index]
            if hasNoiseFloorEstimate {
                // Drop faster when background music fades so quiet dialogue is captured promptly;
                // rise smoothly when music swells so speech isn't prematurely cut off.
                let alpha: Float = (p20 < smoothedNoiseFloor) ? 0.35 : 0.15
                smoothedNoiseFloor += alpha * (p20 - smoothedNoiseFloor)
            } else {
                smoothedNoiseFloor = p20
                hasNoiseFloorEstimate = true
            }
            noiseFloor = smoothedNoiseFloor
        } else {
            noiseFloor = 0
        }

        return max(config.silenceThreshold, min(0.025, noiseFloor * 1.6 + 0.002))
    }

    /// Live mode: how long a silence must last to close the open block. Every cut costs words at its
    /// edges, so a short block waits for a long pause; the longer it gets, the shorter the pause it
    /// accepts, so it closes at a natural point before the window limit. Same rule as
    /// session_pause_commit_ms() in server/other/subdat_server.c.
    private var pauseCommitMs: Int {
        let spokenSec = (buffer.count - trailingSilentSamples) / config.sampleRate
        return max(config.silenceCommitMs, spokenSec < 10 ? 2000 : (spokenSec < 20 ? 1200 : 0))
    }

    public mutating func ingest(
        samples: [Float],
        frameStartSample: Int64,
        hasPlayhead: Bool,
        studioTargetSec: Double
    ) -> IngestOutcome {
        if config.studioMode {
            // Option 1 (studio mode): static dead-silence floor only; never drop leading audio
            // or trim trailing audio based on adaptive background noise estimates.
            var sumSq: Float = 0
            for s in samples {
                sumSq += s * s
            }
            let rms = sqrtf(sumSq / Float(max(1, samples.count)))
            effectiveThreshold = config.silenceThreshold
            let isSilent = rms < effectiveThreshold

            if buffer.isEmpty && isSilent {
                consecutiveSpeechFrames = 0
                return .droppedLeadingSilence
            }

            if buffer.isEmpty {
                windowStartSample = frameStartSample
            }

            buffer.append(contentsOf: samples)

            if isSilent {
                consecutiveSpeechFrames = 0
                trailingSilentSamples += samples.count
            } else {
                consecutiveSpeechFrames += 1
                trailingSilentSamples = 0
            }

            // Studio mode: accumulate long natural chunks with zero partial slicing.
            // 1. Natural pause commit once utterance has >= 0.4 s of audio
            //    (buffer mode: only long pauses such as scene changes; the chunk target cuts the rest)
            let pauseMs = hasPlayhead ? config.studioBufferPauseMs : config.silenceCommitMs
            let pauseSamples = (pauseMs * config.sampleRate) / 1000
            if trailingSilentSamples >= pauseSamples && buffer.count >= config.studioMinUtteranceSamples {
                return .shouldCommitPause(trimTrailingSilence: true)
            }

            // 2. Continuous speech without pause -> commit clean long studio chunk
            if Double(buffer.count) / Double(config.sampleRate) >= studioTargetSec {
                return .shouldCommitStudioChunk
            }

            let activeSpeech = !isSilent && trailingSilentSamples == 0
            return .buffered(isSilent: isSilent, activeSpeech: activeSpeech)
        }

        // Option 2 (live mode): 300 Hz 1-pole high-pass filter for VAD energy only (raw PCM is untouched),
        // gentler adaptive cap, 300 ms pre-roll ring on onset, and softer trailing-silence trim.
        let rc = 1.0 / (2.0 * Float.pi * Self.highPassCutoffHz)
        let dt = 1.0 / Float(max(1, config.sampleRate))
        let alpha = rc / (rc + dt)
        var hpSumSq: Float = 0
        for x in samples {
            let y = alpha * (hpPrevOut + x - hpPrevIn)
            hpPrevIn = x
            hpPrevOut = y
            hpSumSq += y * y
        }
        let vadRms = sqrtf(hpSumSq / Float(max(1, samples.count)))

        effectiveThreshold = updateAdaptiveThreshold(rms: vadRms)
        let isSilent = vadRms < effectiveThreshold

        // Drop leading silence before speech starts, keeping up to 300 ms of raw pre-roll
        if buffer.isEmpty && isSilent {
            consecutiveSpeechFrames = 0
            let cap = preRollCapacity
            if cap > 0 {
                preRoll.append(contentsOf: samples)
                if preRoll.count > cap {
                    preRoll.removeFirst(preRoll.count - cap)
                }
            }
            return .droppedLeadingSilence
        }

        if buffer.isEmpty {
            if !preRoll.isEmpty {
                windowStartSample = max(0, frameStartSample - Int64(preRoll.count))
                buffer.append(contentsOf: preRoll)
                preRoll.removeAll(keepingCapacity: true)
            } else {
                windowStartSample = frameStartSample
            }
        }

        buffer.append(contentsOf: samples)

        if isSilent {
            consecutiveSpeechFrames = 0
            trailingSilentSamples += samples.count
        } else {
            consecutiveSpeechFrames += 1
            // Require either clearly above-threshold audio or 2 consecutive voiced frames to
            // clear trailing silence, preventing single music transients from blocking pause-commits.
            if trailingSilentSamples == 0 || vadRms >= effectiveThreshold * 1.15 || consecutiveSpeechFrames >= 2 {
                trailingSilentSamples = 0
            }
        }

        let activeSpeech = !isSilent && trailingSilentSamples == 0

        // 1. Natural pause commit -> full long-context pass with exact word timestamps
        let commitSamples = (pauseCommitMs * config.sampleRate) / 1000
        if trailingSilentSamples >= commitSamples && buffer.count >= config.minUtteranceSamples {
            return .shouldCommitPause(trimTrailingSilence: true)
        }

        return .buffered(isSilent: isSilent, activeSpeech: activeSpeech)
    }

    public func pauseCommitSlice(trimTrailingSilence: Bool) -> [Float] {
        if trimTrailingSilence {
            let keepPad = (!config.studioMode && effectiveThreshold > config.silenceThreshold)
                ? (config.sampleRate / 2)
                : (config.sampleRate / 6)
            let trimmedEnd = max(config.minUtteranceSamples, buffer.count - max(0, trailingSilentSamples - keepPad))
            return Array(buffer[0..<min(trimmedEnd, buffer.count)])
        } else {
            return buffer
        }
    }

    public mutating func slidePrefix(_ cutOffsetSamples: Int) {
        let clamped = max(0, min(cutOffsetSamples, buffer.count))
        buffer.removeFirst(clamped)
        windowStartSample += Int64(clamped)
        trailingSilentSamples = min(trailingSilentSamples, buffer.count)
    }

    public mutating func resetWindow() {
        buffer.removeAll(keepingCapacity: true)
        trailingSilentSamples = 0
        consecutiveSpeechFrames = 0
        preRoll.removeAll(keepingCapacity: true)
    }

    public mutating func resetVad() {
        rmsHistory.removeAll(keepingCapacity: true)
        rmsHistoryIndex = 0
        smoothedNoiseFloor = 0
        hasNoiseFloorEstimate = false
        consecutiveSpeechFrames = 0
        hpPrevIn = 0
        hpPrevOut = 0
        preRoll.removeAll(keepingCapacity: true)
        effectiveThreshold = config.silenceThreshold
    }
}
