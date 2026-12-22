import Foundation
import XCTest
@testable import SubdatVad

final class AudioGateTests: XCTestCase {
    private struct SliceInterval {
        let startSample: Int
        let endSample: Int

        func durationSec(sampleRate: Int) -> Double {
            Double(endSample - startSample) / Double(sampleRate)
        }
    }

    private struct SimulationResult {
        let emittedSlices: [SliceInterval]
        let speechCoverage: Double
        let sliceDurationsSec: [Double]
        let medianSliceSec: Double
        let finalBufferCount: Int
    }

    // MARK: - Deterministic Audio Synthesis

    private func computeRMS(_ samples: [Float]) -> Float {
        guard !samples.isEmpty else { return 0 }
        var sumSq: Double = 0
        for s in samples {
            let d = Double(s)
            sumSq += d * d
        }
        return Float(sqrt(sumSq / Double(samples.count)))
    }

    private func scaleToRMS(_ samples: [Float], targetRMS: Float) -> [Float] {
        let current = computeRMS(samples)
        guard current > 0 else { return samples }
        let gain = targetRMS / current
        return samples.map { $0 * gain }
    }

    /// Generates realistic speech-like audio: F0 = 140 Hz + formants 550, 1250, 2400 Hz
    /// with 4 Hz syllable-rate amplitude modulation and 30 ms fade-in/out, normalized to ~0.042 RMS.
    private func synthesizeUtterance(durationSec: Double, sampleRate: Int = 16000) -> [Float] {
        let count = Int((durationSec * Double(sampleRate)).rounded())
        let fadeSamples = Int(0.030 * Double(sampleRate))
        var out = [Float](repeating: 0, count: count)

        for i in 0..<count {
            let t = Double(i) / Double(sampleRate)
            let carrier =
                0.65 * sin(2.0 * .pi * 140.0 * t) +
                0.60 * sin(2.0 * .pi * 550.0 * t) +
                0.40 * sin(2.0 * .pi * 1250.0 * t) +
                0.20 * sin(2.0 * .pi * 2400.0 * t)
            let syllableMod = 0.70 + 0.30 * sin(2.0 * .pi * 4.0 * t)
            var env = syllableMod
            if i < fadeSamples {
                env *= Double(i) / Double(max(1, fadeSamples))
            } else if i >= count - fadeSamples {
                env *= Double(count - 1 - i) / Double(max(1, fadeSamples))
            }
            out[i] = Float(carrier * env)
        }

        return scaleToRMS(out, targetRMS: 0.042)
    }

    /// Generates continuous <300 Hz bass/rumble (65 Hz + 110 Hz + 170 Hz) scaled to target RMS.
    private func synthesizeLowFreqRumble(durationSec: Double, rms: Float = 0.028, sampleRate: Int = 16000) -> [Float] {
        let count = Int((durationSec * Double(sampleRate)).rounded())
        var out = [Float](repeating: 0, count: count)
        for i in 0..<count {
            let t = Double(i) / Double(sampleRate)
            let v =
                sin(2.0 * .pi * 65.0 * t + 0.7) +
                0.85 * sin(2.0 * .pi * 110.0 * t + 1.9) +
                0.65 * sin(2.0 * .pi * 170.0 * t + 2.8)
            out[i] = Float(v)
        }
        return scaleToRMS(out, targetRMS: rms)
    }

    /// Generates continuous bass (80 Hz + 140 Hz) + mid-band synth chord (440, 554, 659, 880 Hz)
    /// scaled to 0.023 full-band RMS with ~0.007 >300 Hz RMS.
    private func synthesizeBroadbandMusic(durationSec: Double, rms: Float = 0.023, sampleRate: Int = 16000) -> [Float] {
        let count = Int((durationSec * Double(sampleRate)).rounded())
        var out = [Float](repeating: 0, count: count)
        for i in 0..<count {
            let t = Double(i) / Double(sampleRate)
            let bass = sin(2.0 * .pi * 80.0 * t + 0.9) + sin(2.0 * .pi * 140.0 * t + 1.7)
            let chord = 0.226 * (
                sin(2.0 * .pi * 440.0 * t + 0.4) +
                sin(2.0 * .pi * 554.0 * t + 1.3) +
                sin(2.0 * .pi * 659.0 * t + 2.1) +
                sin(2.0 * .pi * 880.0 * t + 2.9)
            )
            out[i] = Float(bass + chord)
        }
        return scaleToRMS(out, targetRMS: rms)
    }

    /// Deterministic low-amplitude background noise representing dead silence.
    private func synthesizeDeadSilence(durationSec: Double, rms: Float = 0.001, sampleRate: Int = 16000) -> [Float] {
        let count = Int((durationSec * Double(sampleRate)).rounded())
        var out = [Float](repeating: 0, count: count)
        var state: UInt64 = 0x9E37_79B9_7F4A_7C15
        for i in 0..<count {
            state = state &* 6364136223846793005 &+ 1442695040888963407
            let unit = Double(Int64(bitPattern: state) >> 11) / Double(1 << 52)
            out[i] = Float(unit)
        }
        return scaleToRMS(out, targetRMS: rms)
    }

    private func mixInto(_ base: inout [Float], overlay: [Float], atSample offset: Int) {
        for i in 0..<overlay.count {
            let idx = offset + i
            if idx >= 0 && idx < base.count {
                base[idx] += overlay[i]
            }
        }
    }

    // MARK: - Gate Simulation

    private func runGateSimulation(
        pcm: [Float],
        config: AudioGate.Config,
        hasPlayhead: Bool,
        studioTargetSec: Double,
        utteranceIntervals: [(startSample: Int, endSample: Int)],
        drainRemainderAtEnd: Bool = true
    ) -> SimulationResult {
        var gate = AudioGate(config: config)
        let frameSize = config.sampleRate / 10 // 100 ms frames (1,600 samples)
        var emitted: [SliceInterval] = []

        var offset = 0
        while offset + frameSize <= pcm.count {
            let frame = Array(pcm[offset..<(offset + frameSize)])
            let outcome = gate.ingest(
                samples: frame,
                frameStartSample: Int64(offset),
                hasPlayhead: hasPlayhead,
                studioTargetSec: studioTargetSec
            )

            switch outcome {
            case .droppedLeadingSilence, .buffered:
                break
            case .shouldCommitPause(let trimTrailingSilence):
                let sliceStart = Int(gate.windowStartSample)
                let slice = gate.pauseCommitSlice(trimTrailingSilence: trimTrailingSilence)
                if !slice.isEmpty {
                    emitted.append(SliceInterval(startSample: sliceStart, endSample: sliceStart + slice.count))
                }
                gate.resetWindow()
            case .shouldCommitStudioChunk:
                let sliceStart = Int(gate.windowStartSample)
                let cutOffset = max(1, gate.buffer.count - 2 * config.sampleRate)
                emitted.append(SliceInterval(startSample: sliceStart, endSample: sliceStart + cutOffset))
                gate.slidePrefix(cutOffset)
            }

            offset += frameSize
        }

        let remainingBufferCount = gate.buffer.count
        if drainRemainderAtEnd && !gate.buffer.isEmpty {
            let sliceStart = Int(gate.windowStartSample)
            let slice = gate.pauseCommitSlice(trimTrailingSilence: false)
            if !slice.isEmpty {
                emitted.append(SliceInterval(startSample: sliceStart, endSample: sliceStart + slice.count))
            }
            gate.resetWindow()
        }

        // Merge emitted intervals before computing utterance coverage
        let sortedSlices = emitted.sorted { $0.startSample < $1.startSample }
        var mergedSlices: [SliceInterval] = []
        for s in sortedSlices {
            if let last = mergedSlices.last, s.startSample <= last.endSample {
                mergedSlices[mergedSlices.count - 1] = SliceInterval(
                    startSample: last.startSample,
                    endSample: max(last.endSample, s.endSample)
                )
            } else {
                mergedSlices.append(s)
            }
        }

        var totalUtteranceSamples = 0
        var coveredUtteranceSamples = 0
        for u in utteranceIntervals {
            totalUtteranceSamples += max(0, u.endSample - u.startSample)
            for s in mergedSlices {
                let overlap = max(0, min(u.endSample, s.endSample) - max(u.startSample, s.startSample))
                coveredUtteranceSamples += overlap
            }
        }

        let speechCoverage = totalUtteranceSamples > 0
            ? Double(coveredUtteranceSamples) / Double(totalUtteranceSamples)
            : 1.0

        let durations = emitted.map { $0.durationSec(sampleRate: config.sampleRate) }
        let sortedDurations = durations.sorted()
        let medianSec: Double
        if sortedDurations.isEmpty {
            medianSec = 0
        } else if sortedDurations.count % 2 == 1 {
            medianSec = sortedDurations[sortedDurations.count / 2]
        } else {
            let mid = sortedDurations.count / 2
            medianSec = (sortedDurations[mid - 1] + sortedDurations[mid]) / 2.0
        }

        return SimulationResult(
            emittedSlices: emitted,
            speechCoverage: speechCoverage,
            sliceDurationsSec: durations,
            medianSliceSec: medianSec,
            finalBufferCount: remainingBufferCount
        )
    }

    private func formatMetrics(_ name: String, _ res: SimulationResult) -> String {
        let durationsStr = res.sliceDurationsSec.map { String(format: "%.2fs", $0) }.joined(separator: ", ")
        return "[\(name)] speechCoverage=\(String(format: "%.3f", res.speechCoverage)) slices=\(res.emittedSlices.count) medianSliceSec=\(String(format: "%.2f", res.medianSliceSec)) durations=[\(durationsStr)]"
    }

    // MARK: - Tests

    func testStudioModePreservesSpeechOverLowFreqRumble() {
        let sampleRate = 16000
        var pcm = synthesizeLowFreqRumble(durationSec: 25.0, rms: 0.028, sampleRate: sampleRate)
        pcm.append(contentsOf: synthesizeDeadSilence(durationSec: 3.0, rms: 0.001, sampleRate: sampleRate))

        let utteranceTimesSec = [4.0, 8.4, 12.8, 17.2, 21.6]
        let utteranceDurSec = 2.4
        var intervals: [(Int, Int)] = []
        for tSec in utteranceTimesSec {
            let utt = synthesizeUtterance(durationSec: utteranceDurSec, sampleRate: sampleRate)
            let start = Int((tSec * Double(sampleRate)).rounded())
            mixInto(&pcm, overlay: utt, atSample: start)
            intervals.append((start, start + utt.count))
        }

        let config = AudioGate.Config(sampleRate: sampleRate, studioMode: true)
        let res = runGateSimulation(
            pcm: pcm,
            config: config,
            hasPlayhead: true,
            studioTargetSec: 10.0,
            utteranceIntervals: intervals
        )

        let summary = formatMetrics(#function, res)
        print(summary)
        XCTAssertGreaterThanOrEqual(res.speechCoverage, 0.85, summary)
        XCTAssertGreaterThanOrEqual(res.medianSliceSec, 1.5, summary)
    }

    func testStudioModePreservesSpeechOverBroadbandMusic() {
        let sampleRate = 16000
        var pcm = synthesizeBroadbandMusic(durationSec: 25.0, rms: 0.023, sampleRate: sampleRate)
        pcm.append(contentsOf: synthesizeDeadSilence(durationSec: 3.0, rms: 0.001, sampleRate: sampleRate))

        let utteranceTimesSec = [4.0, 8.4, 12.8, 17.2, 21.6]
        let utteranceDurSec = 2.4
        var intervals: [(Int, Int)] = []
        for tSec in utteranceTimesSec {
            let utt = synthesizeUtterance(durationSec: utteranceDurSec, sampleRate: sampleRate)
            let start = Int((tSec * Double(sampleRate)).rounded())
            mixInto(&pcm, overlay: utt, atSample: start)
            intervals.append((start, start + utt.count))
        }

        let config = AudioGate.Config(sampleRate: sampleRate, studioMode: true)
        let res = runGateSimulation(
            pcm: pcm,
            config: config,
            hasPlayhead: true,
            studioTargetSec: 10.0,
            utteranceIntervals: intervals
        )

        let summary = formatMetrics(#function, res)
        print(summary)
        XCTAssertGreaterThanOrEqual(res.speechCoverage, 0.85, summary)
        XCTAssertGreaterThanOrEqual(res.medianSliceSec, 1.5, summary)
    }

    func testLiveModePreservesSpeechOverLowFreqRumble() {
        let sampleRate = 16000
        var pcm = synthesizeLowFreqRumble(durationSec: 20.0, rms: 0.028, sampleRate: sampleRate)
        pcm.append(contentsOf: synthesizeDeadSilence(durationSec: 2.0, rms: 0.001, sampleRate: sampleRate))

        let utteranceTimesSec = [4.0, 8.4, 12.8, 17.2]
        let utteranceDurSec = 2.4
        var intervals: [(Int, Int)] = []
        for tSec in utteranceTimesSec {
            let utt = synthesizeUtterance(durationSec: utteranceDurSec, sampleRate: sampleRate)
            let start = Int((tSec * Double(sampleRate)).rounded())
            mixInto(&pcm, overlay: utt, atSample: start)
            intervals.append((start, start + utt.count))
        }

        let config = AudioGate.Config(sampleRate: sampleRate, studioMode: false)
        let res = runGateSimulation(
            pcm: pcm,
            config: config,
            hasPlayhead: false,
            studioTargetSec: 0,
            utteranceIntervals: intervals
        )

        let summary = formatMetrics(#function, res)
        print(summary)
        XCTAssertGreaterThanOrEqual(res.speechCoverage, 0.80, summary)
        XCTAssertGreaterThanOrEqual(res.emittedSlices.count, 3, summary)
    }

    func testDeadSilenceIsSkippedAndTriggersPauseCommit() {
        let sampleRate = 16000

        // 1. 5 s of dead silence (0.001 RMS) buffers/emits 0 samples in both modes
        let pureSilence = synthesizeDeadSilence(durationSec: 5.0, rms: 0.001, sampleRate: sampleRate)
        for studioMode in [true, false] {
            let config = AudioGate.Config(sampleRate: sampleRate, studioMode: studioMode)
            let res = runGateSimulation(
                pcm: pureSilence,
                config: config,
                hasPlayhead: studioMode,
                studioTargetSec: studioMode ? 10.0 : 0,
                utteranceIntervals: [],
                drainRemainderAtEnd: false
            )
            XCTAssertEqual(res.finalBufferCount, 0, "studioMode=\(studioMode) buffered dead silence")
            XCTAssertEqual(res.emittedSlices.count, 0, "studioMode=\(studioMode) emitted dead silence")
        }

        // 2. Leading dead silence + single 2.4 s utterance + 2.2 s dead silence triggers .shouldCommitPause
        for (studioMode, trailingSec) in [(true, 2.2), (false, 2.2)] {
            let leading = synthesizeDeadSilence(durationSec: 2.0, rms: 0.001, sampleRate: sampleRate)
            let utt = synthesizeUtterance(durationSec: 2.4, sampleRate: sampleRate)
            let trailing = synthesizeDeadSilence(durationSec: trailingSec, rms: 0.001, sampleRate: sampleRate)
            let pcm = leading + utt + trailing
            let config = AudioGate.Config(sampleRate: sampleRate, studioMode: studioMode)
            let res = runGateSimulation(
                pcm: pcm,
                config: config,
                hasPlayhead: studioMode,
                studioTargetSec: studioMode ? 10.0 : 0,
                utteranceIntervals: [(leading.count, leading.count + utt.count)],
                drainRemainderAtEnd: false
            )
            let summary = formatMetrics("\(#function)(studio=\(studioMode))", res)
            print(summary)
            XCTAssertEqual(res.emittedSlices.count, 1, summary)
            XCTAssertEqual(res.finalBufferCount, 0, summary)
            XCTAssertGreaterThanOrEqual(res.speechCoverage, 0.90, summary)
        }
    }

    /// Live mode: the longer the open block, the shorter the pause that closes it.
    func testLivePauseCommitShortensAsTheBlockGrows() {
        for (speechSec, holdsSec, closesSec) in [(4.0, 1.8, 2.2), (14.0, 1.0, 1.4), (24.0, 0.5, 0.8)] {
            for (pauseSec, slices) in [(holdsSec, 0), (closesSec, 1)] {
                let res = runGateSimulation(
                    pcm: synthesizeUtterance(durationSec: speechSec, sampleRate: 16000)
                        + synthesizeDeadSilence(durationSec: pauseSec, rms: 0.001, sampleRate: 16000),
                    config: AudioGate.Config(),
                    hasPlayhead: false,
                    studioTargetSec: 0,
                    utteranceIntervals: [],
                    drainRemainderAtEnd: false
                )
                XCTAssertEqual(res.emittedSlices.count, slices, "\(speechSec) s of speech, \(pauseSec) s pause")
            }
        }
    }
}
