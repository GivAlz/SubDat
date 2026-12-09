import CCohereAsr
import CohereMetal
import Foundation

/// Manages optional Cohere Transcribe 2.0 (2B) weights via cohere-asr.c (Metal backend).
/// Discovery runs at startup; actual GPU weight loading is lazy (on first switch to hybrid/2b
/// mode, or eagerly if --preload-2b is passed). Calls to ensureLoaded() and transcribe()
/// must be serialized on engineQueue (or run at startup before serving requests).
final class Cohere2BManager {
    let modelPath: String?

    private let stateLock = NSLock()
    private var ctx: OpaquePointer?
    private var hasWordTiming: Bool = false

    var isAvailable: Bool {
        modelPath != nil
    }

    var isLoaded: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return ctx != nil
    }

    init(explicitPath: String?, disabled: Bool) {
        if disabled {
            self.modelPath = nil
            return
        }
        self.modelPath = Self.discoverModelPath(explicitPath: explicitPath)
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
        stateLock.lock()
        if ctx != nil {
            stateLock.unlock()
            return true
        }
        stateLock.unlock()

        guard let path = modelPath else { return false }

        stderrPrint("[rtsubs-mac] Loading Cohere 2B model from \(path)...")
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
            stderrPrint("[rtsubs-mac] ERROR: Failed to load Cohere 2B model from \(path)")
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
            format: "[rtsubs-mac] Loaded Cohere 2B (%@, backend=%@, timed=%@) in %.0f ms",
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
        let activeCtx = ctx
        let timed = hasWordTiming
        stateLock.unlock()
        guard let activeCtx else { return nil }

        let cleanFlag: Int32 = (mode == .clean) ? 1 : 0
        let wantWords: Int32 = (timestamps && timed) ? 1 : 0

        var cResult = rtsubs_c_result(text: nil, words: nil, word_count: 0)
        defer { rtsubs_cohere_result_free(&cResult) }

        let t0 = DispatchTime.now().uptimeNanoseconds
        let ok: Int32 = samples.withUnsafeBufferPointer { buf in
            guard let base = buf.baseAddress else { return 0 }
            return language.withCString { langPtr in
                rtsubs_cohere_transcribe(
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

    private static func discoverModelPath(explicitPath: String?) -> String? {
        // 1. Explicit --model-2b PATH
        if let explicit = explicitPath, !explicit.isEmpty {
            let expanded = (explicit as NSString).expandingTildeInPath
            let url = URL(fileURLWithPath: expanded, isDirectory: true).standardizedFileURL
            if isValidModelDir(url) {
                return url.path
            }
            stderrPrint("[rtsubs-mac] WARNING: --model-2b path does not contain valid Cohere 2B weights: \(url.path)")
            return nil
        }

        // 2. $COHERE_2B_DIR environment variable
        if let envPath = ProcessInfo.processInfo.environment["COHERE_2B_DIR"], !envPath.isEmpty {
            let expanded = (envPath as NSString).expandingTildeInPath
            let url = URL(fileURLWithPath: expanded, isDirectory: true).standardizedFileURL
            if isValidModelDir(url) {
                return url.path
            }
            stderrPrint("[rtsubs-mac] WARNING: COHERE_2B_DIR does not contain valid Cohere 2B weights: \(url.path)")
        }

        // 3. Relative/parent search from CWD & executable directory for models/cohere-transcribe-2.0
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

        // 4. ~/.cache/cohere-asr/cohere-transcribe-2.0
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

    private static func isValidModelDir(_ url: URL) -> Bool {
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
