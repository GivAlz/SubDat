import CohereMetal
import CRtsubsDiarizer
import Foundation

let cliUsage = """
rtsubs-mac: Real-time local subtitle WebSocket server powered by cohere-metal (Apple Silicon GPU / ANE).

Usage:
  rtsubs-mac [--host 127.0.0.1] [--port 8765] [--model-dir PATH] [--encoder gpu|ane] [--no-keep-warm] [--diarizer-model PATH] [--ort-lib PATH] [--no-diarization] [--verbose|-v]

Environment:
  COHERE_METAL_DIR      Model bundle directory (default: ~/.cache/cohere-metal/nano)
  COHERE_METAL_ENCODER  gpu (default) or ane (Neural Engine encoder)
  RTSUBS_VERBOSE        Set to 1 to log per-pass diagnostics to stderr
"""

func parseArg(_ name: String, in args: [String]) -> String? {
    guard let idx = args.firstIndex(of: name), idx + 1 < args.count else { return nil }
    return args[idx + 1]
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
let diarizationDisabled = args.contains("--no-diarization")
let diarizerModelPath: String? = parseArg("--diarizer-model", in: args).map { ($0 as NSString).expandingTildeInPath }
let ortLibPath: String? = parseArg("--ort-lib", in: args).map { ($0 as NSString).expandingTildeInPath }
let verboseEnabled: Bool = {
    if args.contains("--verbose") || args.contains("-v") { return true }
    let envVal = ProcessInfo.processInfo.environment["RTSUBS_VERBOSE"]?.lowercased() ?? ""
    return envVal == "1" || envVal == "true" || envVal == "yes"
}()

stderrPrint("[rtsubs-mac] Loading CohereMetal model from \(modelDirURL.path) (encoder: \(encoderBackend.rawValue))...")
let loadStart = DispatchTime.now().uptimeNanoseconds

let engine: Engine
do {
    engine = try Engine(folder: modelDirURL, encoder: encoderBackend)
    try? engine.keepWarm()
} catch {
    stderrPrint("[rtsubs-mac] ERROR: Failed to load cohere-metal engine: \(error.localizedDescription)")
    stderrPrint("[rtsubs-mac] Run ./setup.sh to export Cohere Transcribe 2.0 Nano weights to ~/.cache/cohere-metal/nano")
    exit(1)
}

let loadMs = Double(DispatchTime.now().uptimeNanoseconds - loadStart) / 1e6

let diarizer: OpaquePointer?
let diarizerBackend: String
if diarizationDisabled {
    diarizer = nil
    diarizerBackend = "disabled"
    stderrPrint("[rtsubs-mac] Speaker diarization disabled (--no-diarization)")
} else {
    let d = rtsubs_diarizer_create(diarizerModelPath, ortLibPath)
    diarizer = d
    if let d, let cStr = rtsubs_diarizer_backend(d) {
        diarizerBackend = String(cString: cStr)
    } else {
        diarizerBackend = "disabled"
    }
    stderrPrint("[rtsubs-mac] Speaker diarization backend: \(diarizerBackend)")
}

stderrPrint(String(format: "[rtsubs-mac] Ready on %@ (%.0f ms). Listening on http://%@:%u (ws://%@:%u/ws)",
                   engine.device.name, loadMs, host, port, host, port))

let engineQueue = DispatchQueue(label: "rtsubs.cohere-metal.engine", qos: .userInteractive)
let languages = ["auto", "ar", "de", "el", "en", "es", "fr", "it", "ja", "ko", "nl", "pl", "pt", "vi", "zh"]

let healthJSON: String = {
    let payload: [String: Any] = [
        "ok": true,
        "backend": "cohere-metal",
        "platform": "macos",
        "engine": encoderBackend.rawValue,
        "device": engine.device.name,
        "model": engine.model.config.model,
        "diarization": diarizerBackend,
        "languages": languages,
    ]
    let data = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{\"ok\":true}".utf8)
    return String(data: data, encoding: .utf8) ?? "{\"ok\":true}"
}()

let server = LocalWebSocketServer(
    host: host,
    port: port,
    healthProvider: { healthJSON },
    onConnect: { conn in
        stderrPrint("[rtsubs-mac] Client connected")
        let session = TranscriberSession(
            engine: engine,
            engineQueue: engineQueue,
            conn: conn,
            backendEngineLabel: encoderBackend.rawValue,
            keepWarmEnabled: keepWarmEnabled,
            diarizer: diarizer,
            diarizationBackend: diarizerBackend,
            verbose: verboseEnabled
        )
        session.start()
        return (
            onText: { text in session.handleControlMessage(text) },
            onBinary: { data in session.handleAudioPCM16(data) },
            onClose: {
                stderrPrint("[rtsubs-mac] Client disconnected")
                session.stop()
            }
        )
    }
)

do {
    try server.runForever()
} catch {
    if let diarizer {
        rtsubs_diarizer_destroy(diarizer)
    }
    stderrPrint("[rtsubs-mac] Fatal server error: \(error.localizedDescription)")
    exit(1)
}
