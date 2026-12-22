import CCohereAsr
import CohereMetal
import Foundation

/// Manages optional Cohere Transcribe 2.0 (2B) weights: converted for cohere-metal, as setup.sh downloads them
/// (about 3x faster), or else Cohere's original, through cohere-asr.c (Metal backend).
/// Discovery runs at startup; actual GPU weight loading is lazy (on first switch to hybrid/2b
/// mode, or eagerly if --preload-2b is passed). Calls to ensureLoaded() and transcribe()
/// must be serialized on engineQueue (or run at startup before serving requests).
final class Cohere2BManager {
    /// Model folders to try, best first.
    let modelPaths: [String]

    private let stateLock = NSLock()
    private var engine: Engine?
    private var ctx: OpaquePointer?
    private var hasWordTiming: Bool = false

    var isAvailable: Bool {
        !modelPaths.isEmpty
    }

    var isLoaded: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return engine != nil || ctx != nil
    }

    init(explicitPath: String?, disabled: Bool) {
        modelPaths = disabled ? [] : Self.discoverModelPaths(explicitPath: explicitPath)
    }

    deinit {
        stateLock.lock()
        let activeCtx = ctx
        ctx = nil
        stateLock.unlock()
        if let activeCtx {
            cohere_free(activeCtx)
        }
    }

    func ensureLoaded() -> Bool {
        isLoaded || modelPaths.contains { path in
            Self.isConverted(URL(fileURLWithPath: path)) ? loadConverted(path) : loadOriginal(path)
        }
    }

    private func loadConverted(_ path: String) -> Bool {
        stderrPrint("[subdat-mac] Loading Cohere 2B model from \(path)...")
        let t0 = DispatchTime.now().uptimeNanoseconds
        do {
            let loaded = try Engine(folder: URL(fileURLWithPath: path, isDirectory: true))
            try? loaded.keepWarm() // the first pass compiles shaders
            stateLock.lock()
            engine = loaded
            stateLock.unlock()
        } catch {
            stderrPrint("[subdat-mac] ERROR: Failed to load Cohere 2B model from \(path): \(error.localizedDescription)")
            return false
        }
        let loadMs = Double(DispatchTime.now().uptimeNanoseconds - t0) / 1e6
        stderrPrint(String(format: "[subdat-mac] Loaded Cohere 2B (cohere-metal) in %.0f ms", loadMs))
        return true
    }

    private func loadOriginal(_ path: String) -> Bool {
        stderrPrint("[subdat-mac] Loading Cohere 2B model from \(path)...")
        let t0 = DispatchTime.now().uptimeNanoseconds

        var loadedTimed = true
        var loadedCtx = path.withCString { cPath in
            cohere_load_timed(cPath, 0)
        }
        if loadedCtx == nil {
            loadedTimed = false
            loadedCtx = path.withCString { cPath in
                cohere_load(cPath, 0)
            }
        }

        guard let validCtx = loadedCtx else {
            stderrPrint("[subdat-mac] ERROR: Failed to load Cohere 2B model from \(path)")
            return false
        }

        let loadMs = Double(DispatchTime.now().uptimeNanoseconds - t0) / 1e6

        stateLock.lock()
        ctx = validCtx
        hasWordTiming = loadedTimed
        stateLock.unlock()

        let variant = cohere_variant(validCtx).map { String(cString: $0) } ?? "2b"
        let backend = cohere_backend().map { String(cString: $0) } ?? "metal"
        stderrPrint(String(
            format: "[subdat-mac] Loaded Cohere 2B (%@, backend=%@, timed=%@) in %.0f ms",
            variant, backend, loadedTimed ? "true" : "false", loadMs
        ))
        return true
    }

    func transcribe(
        _ samples: [Float],
        mode: Engine.Mode,
        language: String,
        timestamps: Bool
    ) -> (text: String, words: [(String, Double, Double)], wallMs: Double)? {
        guard !samples.isEmpty else { return ("", [], 0.0) }
        guard ensureLoaded() else { return nil }

        stateLock.lock()
        let activeEngine = engine
        let activeCtx = ctx
        let timed = hasWordTiming
        stateLock.unlock()
        if let activeEngine {
            let t0 = DispatchTime.now().uptimeNanoseconds
            do {
                // A bundle without the word timestamp heads still gives the text.
                let res = try (try? activeEngine.transcribe(samples, mode: mode, language: language, timestamps: timestamps))
                    ?? activeEngine.transcribe(samples, mode: mode, language: language, timestamps: false)
                let wallMs = Double(DispatchTime.now().uptimeNanoseconds - t0) / 1e6
                return (res.text, res.words.map { ($0.text, $0.start, $0.end) }, wallMs)
            } catch {
                stderrPrint("[subdat-mac] ERROR: Cohere 2B transcription failed: \(error.localizedDescription)")
                return nil
            }
        }
        guard let activeCtx else { return nil }

        let cleanFlag: Int32 = (mode == .clean) ? 1 : 0
        let wantWords: Int32 = (timestamps && timed) ? 1 : 0

        var cResult = subdat_c_result(text: nil, words: nil, word_count: 0)
        defer { subdat_cohere_result_free(&cResult) }

        let t0 = DispatchTime.now().uptimeNanoseconds
        let ok: Int32 = samples.withUnsafeBufferPointer { buf in
            guard let base = buf.baseAddress else { return 0 }
            return language.withCString { langPtr in
                subdat_cohere_transcribe(
                    activeCtx,
                    base,
                    buf.count,
                    langPtr,
                    cleanFlag,
                    wantWords,
                    &cResult
                )
            }
        }
        let wallMs = Double(DispatchTime.now().uptimeNanoseconds - t0) / 1e6

        guard ok != 0 else { return nil }

        let text = cResult.text.map { String(cString: $0) } ?? ""
        var words: [(String, Double, Double)] = []
        if let wordPtr = cResult.words, cResult.word_count > 0 {
            words.reserveCapacity(cResult.word_count)
            for i in 0..<cResult.word_count {
                let w = wordPtr[i]
                if let wText = w.text {
                    words.append((String(cString: wText), w.start, w.end))
                }
            }
        }
        return (text, words, wallMs)
    }

    // MARK: - Model Directory Discovery

    private static func discoverModelPaths(explicitPath: String?) -> [String] {
        // 1. Explicit --model-2b PATH
        if let explicit = explicitPath, !explicit.isEmpty {
            let expanded = (explicit as NSString).expandingTildeInPath
            let url = URL(fileURLWithPath: expanded, isDirectory: true).standardizedFileURL
            if isValidModelDir(url) {
                return [url.path]
            }
            stderrPrint("[subdat-mac] WARNING: --model-2b path does not contain valid Cohere 2B weights: \(url.path)")
            return []
        }

        // 2. $COHERE_2B_DIR environment variable
        if let envPath = ProcessInfo.processInfo.environment["COHERE_2B_DIR"], !envPath.isEmpty {
            let expanded = (envPath as NSString).expandingTildeInPath
            let url = URL(fileURLWithPath: expanded, isDirectory: true).standardizedFileURL
            if isValidModelDir(url) {
                return [url.path]
            }
            stderrPrint("[subdat-mac] WARNING: COHERE_2B_DIR does not contain valid Cohere 2B weights: \(url.path)")
        }

        // 3. The converted model, with the original as a fallback if it does not load
        let converted = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".cache/cohere-metal/full-q8", isDirectory: true)
        return [isConverted(converted) ? converted.path : nil, discoverOriginalPath()].compactMap { $0 }
    }

    private static func discoverOriginalPath() -> String? {
        // Relative/parent search from CWD & executable directory for models/cohere-transcribe-2.0
        var searchRoots: [URL] = [
            URL(fileURLWithPath: FileManager.default.currentDirectoryPath, isDirectory: true).standardizedFileURL
        ]
        if let arg0 = CommandLine.arguments.first, !arg0.isEmpty {
            let exeDir = URL(fileURLWithPath: arg0)
                .resolvingSymlinksInPath()
                .deletingLastPathComponent()
                .standardizedFileURL
            if !searchRoots.contains(exeDir) {
                searchRoots.append(exeDir)
            }
        }

        for root in searchRoots {
            if let found = searchParentsForModel(startingAt: root) {
                return found
            }
        }

        // ~/.cache/cohere-asr/cohere-transcribe-2.0
        let cacheDir = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".cache/cohere-asr/cohere-transcribe-2.0", isDirectory: true)
            .standardizedFileURL
        if isValidModelDir(cacheDir) {
            return cacheDir.path
        }

        return nil
    }

    private static func searchParentsForModel(startingAt startDir: URL) -> String? {
        var current = startDir
        for _ in 0..<8 {
            let candidate = current
                .appendingPathComponent("models/cohere-transcribe-2.0", isDirectory: true)
                .standardizedFileURL
            if isValidModelDir(candidate) {
                return candidate.path
            }
            let parent = current.deletingLastPathComponent()
            if parent.path == current.path {
                break
            }
            current = parent
        }
        return nil
    }

    private static func isConverted(_ url: URL) -> Bool {
        ["weights.bin", "index.json"].allSatisfy {
            FileManager.default.fileExists(atPath: url.appendingPathComponent($0).path)
        }
    }

    private static func isValidModelDir(_ url: URL) -> Bool {
        if isConverted(url) { return true }
        let fm = FileManager.default
        var isDir: ObjCBool = false
        guard fm.fileExists(atPath: url.path, isDirectory: &isDir), isDir.boolValue else {
            return false
        }

        let configPath = url.appendingPathComponent("config.json").path
        guard fm.fileExists(atPath: configPath) else {
            return false
        }

        let singleSafetensors = url.appendingPathComponent("model.safetensors").path
        if fm.fileExists(atPath: singleSafetensors) {
            return true
        }

        guard let entries = try? fm.contentsOfDirectory(atPath: url.path) else {
            return false
        }
        return entries.contains { name in
            name.hasPrefix("model-00001-of-") && name.hasSuffix(".safetensors")
        }
    }
}
