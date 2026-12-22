import CohereMetal
import CSubdatDiarizer
import Foundation

let cliUsage = """
subdat-mac: Real-time local subtitle WebSocket server powered by cohere-metal (Apple Silicon GPU / ANE) with optional Cohere Transcribe 2.0 (2B).

Usage:
  subdat-mac [--host 127.0.0.1] [--port 8765] [--model-dir PATH] [--encoder gpu|ane] [--no-keep-warm] [--model-2b PATH] [--nano-only] [--preload-2b] [--diarizer-model PATH] [--diarizer-seg-model PATH] [--ort-lib PATH] [--no-segmentation] [--no-diarization] [--transcribe] [--web-dir PATH] [--verbose|-v]

Environment:
  COHERE_METAL_DIR      Nano model bundle directory (default: ~/.cache/cohere-metal/nano)
  COHERE_METAL_ENCODER  gpu (default) or ane (Neural Engine encoder)
  COHERE_2B_DIR         Optional Cohere Transcribe 2.0 (2B) model directory for hybrid/2b quality modes, converted
                        (default: ~/.cache/cohere-metal/full-q8) or Cohere's original
  SUBDAT_VERBOSE        Set to 1 to log per-pass diagnostics to stderr
"""

func parseArg(_ name: String, in args: [String]) -> String? {
    guard let idx = args.firstIndex(of: name), idx + 1 < args.count else { return nil }
    return args[idx + 1]
}

func withOptionalCString<R>(_ string: String?, _ body: (UnsafePointer<CChar>?) -> R) -> R {
    if let string {
        return string.withCString { body($0) }
    }
    return body(nil)
}

func stderrPrint(_ message: String) {
    FileHandle.standardError.write(Data((message + "\n").utf8))
}

let args = Array(CommandLine.arguments.dropFirst())
if args.contains("--help") || args.contains("-h") {
    print(cliUsage)
    exit(0)
}

let host = parseArg("--host", in: args) ?? "127.0.0.1"
let port = UInt16(parseArg("--port", in: args) ?? "8765") ?? 8765
let modelDirURL: URL = {
    if let p = parseArg("--model-dir", in: args) {
        return URL(fileURLWithPath: (p as NSString).expandingTildeInPath, isDirectory: true)
    }
    return Model.defaultFolder
}()

let encoderStr = (parseArg("--encoder", in: args) ?? ProcessInfo.processInfo.environment["COHERE_METAL_ENCODER"] ?? "gpu").lowercased()
let encoderBackend: Engine.EncoderBackend = (encoderStr == "ane" || encoderStr == "neuralengine") ? .neuralEngine : .gpu
let keepWarmEnabled = !args.contains("--no-keep-warm")
let model2BPath: String? = parseArg("--model-2b", in: args)
let nanoOnly = args.contains("--nano-only")
let preload2B = args.contains("--preload-2b")
let diarizationDisabled = args.contains("--no-diarization")
let segmentationDisabled = args.contains("--no-segmentation")
let diarizerModelPath: String? = parseArg("--diarizer-model", in: args).map { ($0 as NSString).expandingTildeInPath }
let diarizerSegModelPath: String? = parseArg("--diarizer-seg-model", in: args).map { ($0 as NSString).expandingTildeInPath }
let ortLibPath: String? = parseArg("--ort-lib", in: args).map { ($0 as NSString).expandingTildeInPath }
let webDirArg: String? = parseArg("--web-dir", in: args).map { ($0 as NSString).expandingTildeInPath }
let transcribeUIEnabled = args.contains("--transcribe") || webDirArg != nil
let webRootURL: URL? = {
    guard transcribeUIEnabled else { return nil }
    let fm = FileManager.default
    var candidates: [URL] = []
    if let explicit = webDirArg {
        candidates.append(URL(fileURLWithPath: explicit, isDirectory: true))
    } else {
        let cwd = URL(fileURLWithPath: fm.currentDirectoryPath, isDirectory: true)
        candidates.append(cwd.appendingPathComponent("extension", isDirectory: true))
        let binDir = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL.deletingLastPathComponent()
        candidates.append(binDir.appendingPathComponent("../../../../extension", isDirectory: true).standardizedFileURL)
        candidates.append(binDir.appendingPathComponent("../../../extension", isDirectory: true).standardizedFileURL)
    }
    for dir in candidates {
        let page = dir.appendingPathComponent("transcribe/transcribe.html")
        if fm.fileExists(atPath: page.path) {
            return dir.standardizedFileURL
        }
    }
    stderrPrint("[subdat-mac] ERROR: --transcribe could not find extension/transcribe/transcribe.html (pass --web-dir PATH)")
    exit(1)
}()
let verboseEnabled: Bool = {
    if args.contains("--verbose") || args.contains("-v") { return true }
    let envVal = ProcessInfo.processInfo.environment["SUBDAT_VERBOSE"]?.lowercased() ?? ""
    return envVal == "1" || envVal == "true" || envVal == "yes"
}()

stderrPrint("[subdat-mac] Loading CohereMetal model from \(modelDirURL.path) (encoder: \(encoderBackend.rawValue))...")
let loadStart = DispatchTime.now().uptimeNanoseconds

let engine: Engine
do {
    engine = try Engine(folder: modelDirURL, encoder: encoderBackend)
    try? engine.keepWarm()
} catch {
    stderrPrint("[subdat-mac] ERROR: Failed to load cohere-metal engine: \(error.localizedDescription)")
    stderrPrint("[subdat-mac] Run ./setup.sh to download Cohere Transcribe 2.0 Nano weights to ~/.cache/cohere-metal/nano")
    exit(1)
}

let loadMs = Double(DispatchTime.now().uptimeNanoseconds - loadStart) / 1e6

let cohere2B = Cohere2BManager(explicitPath: model2BPath, disabled: nanoOnly)
if nanoOnly {
    stderrPrint("[subdat-mac] Cohere 2B disabled (--nano-only)")
} else if let path2B = cohere2B.modelPaths.first {
    if preload2B {
        _ = cohere2B.ensureLoaded()
    } else {
        stderrPrint("[subdat-mac] Cohere 2B available at \(path2B) (lazy-loaded on hybrid/2b mode)")
    }
} else {
    stderrPrint("[subdat-mac] Cohere 2B weights not found (Nano-only; pass --model-2b or set COHERE_2B_DIR to enable hybrid/2b)")
}

let diarizer: OpaquePointer?
let diarizerBackend: String
if diarizationDisabled {
    diarizer = nil
    diarizerBackend = "disabled"
    stderrPrint("[subdat-mac] Speaker diarization disabled (--no-diarization)")
} else {
    let d = withOptionalCString(diarizerModelPath) { embPtr in
        withOptionalCString(diarizerSegModelPath) { segPtr in
            withOptionalCString(ortLibPath) { ortPtr in
                var cfg = subdat_diarizer_config(
                    embedding_model_path: embPtr,
                    seg_model_path: segPtr,
                    ort_lib_path: ortPtr,
                    disable_segmentation: segmentationDisabled ? 1 : 0
                )
                return subdat_diarizer_create_ex(&cfg)
            }
        }
    }
    diarizer = d
    if let d, let cStr = subdat_diarizer_backend(d) {
        diarizerBackend = String(cString: cStr)
    } else {
        diarizerBackend = "disabled"
    }
    stderrPrint("[subdat-mac] Speaker diarization backend: \(diarizerBackend)")
}

let portFile = ProcessInfo.processInfo.environment["SUBDAT_PORT_FILE"].flatMap { $0.isEmpty ? nil : $0 }
let authToken: String? = ProcessInfo.processInfo.environment["SUBDAT_TOKEN_FILE"]
    .flatMap { $0.isEmpty ? nil : try? String(contentsOfFile: $0, encoding: .utf8) }
    .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
    .flatMap { $0.isEmpty ? nil : $0 }

let engineQueue = DispatchQueue(label: "subdat.cohere-metal.engine", qos: .userInteractive)
let languages = ["auto", "ar", "de", "el", "en", "es", "fr", "it", "ja", "ko", "nl", "pl", "pt", "vi", "zh"]

let qualityModeLock = NSLock()
var activeQualityMode = "nano"

let makeHealthJSON: () -> String = {
    qualityModeLock.lock()
    let currentQualityMode = activeQualityMode
    qualityModeLock.unlock()

    let payload: [String: Any] = [
        "ok": true,
        "backend": "cohere-metal",
        "platform": "macos",
        "engine": encoderBackend.rawValue,
        "device": engine.device.name,
        "model": engine.model.config.model,
        "models": [
            "nano": true,
            "2bAvailable": cohere2B.isAvailable,
            "2bLoaded": cohere2B.isLoaded,
        ],
        "qualityMode": currentQualityMode,
        "diarization": diarizerBackend,
        "languages": languages,
    ]
    let data = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{\"ok\":true}".utf8)
    return String(data: data, encoding: .utf8) ?? "{\"ok\":true}"
}

let server = LocalWebSocketServer(
    host: host,
    port: port,
    fallbackToEphemeral: portFile != nil,
    authToken: authToken,
    webRoot: webRootURL,
    healthProvider: makeHealthJSON,
    onListening: { actualPort in
        if actualPort != port {
            stderrPrint("[subdat-mac] Port \(port) unavailable; bound ephemeral port \(actualPort)")
        }
        stderrPrint(String(format: "[subdat-mac] Ready on %@ (%.0f ms). Listening on http://%@:%u (ws://%@:%u/ws)",
                           engine.device.name, loadMs, host, actualPort, host, actualPort))
        if webRootURL != nil {
            stderrPrint("[subdat-mac] Transcribe UI: http://\(host):\(actualPort)/")
        }
        if let portFile {
            try? "\(actualPort)\n".write(toFile: portFile, atomically: true, encoding: .utf8)
        }
    },
    onConnect: { conn in
        stderrPrint("[subdat-mac] Client connected")
        let session = TranscriberSession(
            engine: engine,
            cohere2B: cohere2B,
            engineQueue: engineQueue,
            conn: conn,
            backendEngineLabel: encoderBackend.rawValue,
            keepWarmEnabled: keepWarmEnabled,
            diarizer: diarizer,
            diarizationBackend: diarizerBackend,
            verbose: verboseEnabled,
            onQualityModeChange: { newMode in
                qualityModeLock.lock()
                activeQualityMode = newMode
                qualityModeLock.unlock()
            }
        )
        session.start()
        return (
            onText: { text in session.handleControlMessage(text) },
            onBinary: { data in session.handleAudioPCM16(data) },
            onClose: {
                stderrPrint("[subdat-mac] Client disconnected")
                session.stop()
            }
        )
    }
)

do {
    try server.runForever()
} catch {
    if let diarizer {
        subdat_diarizer_destroy(diarizer)
    }
    stderrPrint("[subdat-mac] Fatal server error: \(error.localizedDescription)")
    exit(1)
}
