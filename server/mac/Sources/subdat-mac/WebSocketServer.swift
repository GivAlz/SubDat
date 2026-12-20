import CryptoKit
import Darwin
import Foundation

/// Minimal zero-dependency HTTP (/health) + RFC 6455 WebSocket server over POSIX sockets.
final class WebSocketConnection {
    let fd: Int32
    private let sendLock = NSLock()
    private var closed = false

    init(fd: Int32) {
        self.fd = fd
    }

    var isClosed: Bool {
        sendLock.lock()
        defer { sendLock.unlock() }
        return closed
    }

    func sendText(_ text: String) {
        guard let data = text.data(using: .utf8) else { return }
        sendFrame(opcode: 0x1, payload: data)
    }

    func sendPong(_ payload: Data) {
        sendFrame(opcode: 0xA, payload: payload)
    }

    func close() {
        sendLock.lock()
        if closed {
            sendLock.unlock()
            return
        }
        closed = true
        let header: [UInt8] = [0x88, 0x00]
        _ = header.withUnsafeBytes { writeAll(fd: fd, ptr: $0.baseAddress!, count: $0.count) }
        Darwin.shutdown(fd, SHUT_RDWR)
        Darwin.close(fd)
        sendLock.unlock()
    }

    private func sendFrame(opcode: UInt8, payload: Data) {
        sendLock.lock()
        defer { sendLock.unlock() }
        guard !closed else { return }

        var frame = Data()
        frame.reserveCapacity(payload.count + 10)
        frame.append(0x80 | opcode) // FIN = 1

        let len = payload.count
        if len < 126 {
            frame.append(UInt8(len))
        } else if len <= 0xFFFF {
            frame.append(126)
            frame.append(UInt8((len >> 8) & 0xFF))
            frame.append(UInt8(len & 0xFF))
        } else {
            frame.append(127)
            let len64 = UInt64(len)
            for shift in stride(from: 56, through: 0, by: -8) {
                frame.append(UInt8((len64 >> shift) & 0xFF))
            }
        }
        frame.append(payload)

        let ok = frame.withUnsafeBytes { raw -> Bool in
            guard let base = raw.baseAddress else { return true }
            return writeAll(fd: fd, ptr: base, count: raw.count)
        }
        if !ok {
            closed = true
            Darwin.close(fd)
        }
    }
}

private func writeAll(fd: Int32, ptr: UnsafeRawPointer, count: Int) -> Bool {
    var sent = 0
    while sent < count {
        let n = Darwin.send(fd, ptr.advanced(by: sent), count - sent, 0)
        if n < 0 {
            if errno == EINTR { continue }
            return false
        }
        if n == 0 { return false }
        sent += n
    }
    return true
}

private func readExact(fd: Int32, into buffer: inout [UInt8], count: Int) -> Bool {
    buffer.removeAll(keepingCapacity: true)
    buffer.reserveCapacity(count)
    var chunk = [UInt8](repeating: 0, count: min(count, 16384))
    var remaining = count
    while remaining > 0 {
        let toRead = min(remaining, chunk.count)
        let n = chunk.withUnsafeMutableBytes { raw -> Int in
            Darwin.recv(fd, raw.baseAddress!, toRead, 0)
        }
        if n < 0 {
            if errno == EINTR { continue }
            return false
        }
        if n == 0 { return false }
        buffer.append(contentsOf: chunk[0..<n])
        remaining -= n
    }
    return true
}

final class LocalWebSocketServer {
    typealias HealthProvider = () -> String
    typealias ClientHandler = (
        _ conn: WebSocketConnection,
        _ onText: @escaping (String) -> Void,
        _ onBinary: @escaping (Data) -> Void,
        _ onClose: @escaping () -> Void
    ) -> Void

    private let host: String
    private let port: UInt16
    private var actualPort: UInt16
    private let fallbackToEphemeral: Bool
    private let authToken: String?
    private let webRoot: URL?
    private let healthProvider: HealthProvider
    private let onListening: ((UInt16) -> Void)?
    private let onConnect: (WebSocketConnection) -> (
        onText: (String) -> Void,
        onBinary: (Data) -> Void,
        onClose: () -> Void
    )

    init(
        host: String,
        port: UInt16,
        fallbackToEphemeral: Bool = false,
        authToken: String? = nil,
        webRoot: URL? = nil,
        healthProvider: @escaping HealthProvider,
        onListening: ((UInt16) -> Void)? = nil,
        onConnect: @escaping (WebSocketConnection) -> (
            onText: (String) -> Void,
            onBinary: (Data) -> Void,
            onClose: () -> Void
        )
    ) {
        self.host = host
        self.port = port
        self.actualPort = port
        self.fallbackToEphemeral = fallbackToEphemeral
        self.authToken = authToken
        self.webRoot = webRoot?.standardizedFileURL
        self.healthProvider = healthProvider
        self.onListening = onListening
        self.onConnect = onConnect
    }

    func runForever() throws -> Never {
        signal(SIGPIPE, SIG_IGN)

        let listenFD = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard listenFD >= 0 else {
            throw NSError(domain: "subdat.socket", code: Int(errno), userInfo: [NSLocalizedDescriptionKey: "socket() failed"])
        }

        var yes: Int32 = 1
        setsockopt(listenFD, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        if host == "0.0.0.0" {
            addr.sin_addr.s_addr = INADDR_ANY
        } else {
            guard inet_pton(AF_INET, host, &addr.sin_addr) == 1 else {
                Darwin.close(listenFD)
                throw NSError(domain: "subdat.socket", code: 1, userInfo: [NSLocalizedDescriptionKey: "Invalid IPv4 host: \(host)"])
            }
        }

        let doBind: (inout sockaddr_in) -> Int32 = { a in
            withUnsafePointer(to: &a) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.bind(listenFD, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
                }
            }
        }
        var bindRes = doBind(&addr)
        if bindRes != 0 && errno == EADDRINUSE && fallbackToEphemeral && port != 0 {
            addr.sin_port = 0
            bindRes = doBind(&addr)
        }
        guard bindRes == 0 else {
            let err = errno
            Darwin.close(listenFD)
            throw NSError(
                domain: "subdat.socket",
                code: Int(err),
                userInfo: [NSLocalizedDescriptionKey: "bind(\(host):\(port)) failed: \(String(cString: strerror(err)))"]
            )
        }

        guard Darwin.listen(listenFD, 16) == 0 else {
            let err = errno
            Darwin.close(listenFD)
            throw NSError(domain: "subdat.socket", code: Int(err), userInfo: [NSLocalizedDescriptionKey: "listen() failed"])
        }

        var boundAddr = sockaddr_in()
        var boundLen = socklen_t(MemoryLayout<sockaddr_in>.size)
        let boundPort: UInt16 = withUnsafeMutablePointer(to: &boundAddr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.getsockname(listenFD, $0, &boundLen)
            }
        } == 0 ? UInt16(bigEndian: boundAddr.sin_port) : port
        actualPort = boundPort
        onListening?(boundPort)

        while true {
            var clientAddr = sockaddr_in()
            var clientLen = socklen_t(MemoryLayout<sockaddr_in>.size)
            let clientFD = withUnsafeMutablePointer(to: &clientAddr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.accept(listenFD, $0, &clientLen)
                }
            }
            if clientFD < 0 {
                if errno == EINTR { continue }
                continue
            }

            var noSigPipe: Int32 = 1
            setsockopt(clientFD, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))

            DispatchQueue.global(qos: .userInitiated).async {
                self.handleClient(fd: clientFD)
            }
        }
    }

    private func handleClient(fd: Int32) {
        // Read HTTP request header (up to 16 KB)
        var reqData = Data()
        var buf = [UInt8](repeating: 0, count: 4096)
        let separator = Data("\r\n\r\n".utf8)
        while reqData.count < 16384 {
            let n = buf.withUnsafeMutableBytes { Darwin.recv(fd, $0.baseAddress!, 4096, 0) }
            if n <= 0 {
                Darwin.close(fd)
                return
            }
            reqData.append(contentsOf: buf[0..<n])
            if reqData.range(of: separator) != nil { break }
        }

        guard let headerEnd = reqData.range(of: separator),
              let headerText = String(data: reqData[..<headerEnd.lowerBound], encoding: .utf8)
        else {
            Darwin.close(fd)
            return
        }

        let lines = headerText.components(separatedBy: "\r\n")
        guard let requestLine = lines.first else {
            Darwin.close(fd)
            return
        }
        let parts = requestLine.split(separator: " ")
        guard parts.count >= 2 else {
            Darwin.close(fd)
            return
        }
        let method = String(parts[0])
        let path = String(parts[1])

        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            if let colon = line.firstIndex(of: ":") {
                let key = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
                let val = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
                headers[key] = val
            }
        }

        if method == "OPTIONS" {
            let resp = "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n"
            let bytes = Array(resp.utf8)
            _ = bytes.withUnsafeBytes { writeAll(fd: fd, ptr: $0.baseAddress!, count: $0.count) }
            Darwin.close(fd)
            return
        }

        // WebSocket upgrade?
        if headers["upgrade"]?.lowercased() == "websocket", let wsKey = headers["sec-websocket-key"] {
            let badOrigin = headers["origin"].map { !isAllowedOrigin($0) } ?? false
            let badToken: Bool = {
                guard let expected = authToken else { return false }
                let query = path.split(separator: "?", maxSplits: 1).dropFirst().first ?? ""
                let provided = query.split(separator: "&")
                    .first { $0.hasPrefix("token=") }
                    .map { String($0.dropFirst(6)) } ?? ""
                return !Self.constantTimeEqual(provided, expected)
            }()
            if badOrigin || badToken {
                let forbidden = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                let fBytes = Array(forbidden.utf8)
                _ = fBytes.withUnsafeBytes { writeAll(fd: fd, ptr: $0.baseAddress!, count: $0.count) }
                Darwin.close(fd)
                return
            }

            let acceptInput = wsKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
            let sha1 = Insecure.SHA1.hash(data: Data(acceptInput.utf8))
            let accept = Data(sha1).base64EncodedString()
            let resp = "HTTP/1.1 101 Switching Protocols\r\n" +
                "Upgrade: websocket\r\n" +
                "Connection: Upgrade\r\n" +
                "Sec-WebSocket-Accept: \(accept)\r\n\r\n"
            let respBytes = Array(resp.utf8)
            guard respBytes.withUnsafeBytes({ writeAll(fd: fd, ptr: $0.baseAddress!, count: $0.count) }) else {
                Darwin.close(fd)
                return
            }

            let conn = WebSocketConnection(fd: fd)
            let callbacks = onConnect(conn)
            let leftover = reqData.count > headerEnd.upperBound ? Data(reqData[headerEnd.upperBound...]) : Data()
            runWebSocketLoop(conn: conn, initialBytes: leftover, callbacks: callbacks)
            callbacks.onClose()
            conn.close()
            return
        }

        let cleanPath = String(path.split(separator: "?", maxSplits: 1).first ?? Substring(path))

        // HTTP /health endpoint (and / when standalone transcribe UI is disabled)
        if method == "GET" && (cleanPath == "/health" || (webRoot == nil && cleanPath == "/")) {
            let body = healthProvider()
            let bodyData = Data(body.utf8)
            let resp = "HTTP/1.1 200 OK\r\n" +
                "Content-Type: application/json; charset=utf-8\r\n" +
                "Content-Length: \(bodyData.count)\r\n" +
                "Connection: close\r\n\r\n"
            var out = Data(resp.utf8)
            out.append(bodyData)
            _ = out.withUnsafeBytes { writeAll(fd: fd, ptr: $0.baseAddress!, count: $0.count) }
            Darwin.close(fd)
            return
        }

        // Standalone transcribe web UI (--transcribe)
        if method == "GET", let root = webRoot {
            if cleanPath == "/" {
                let redir = "HTTP/1.1 302 Found\r\nLocation: /transcribe/transcribe.html\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                let rBytes = Array(redir.utf8)
                _ = rBytes.withUnsafeBytes { writeAll(fd: fd, ptr: $0.baseAddress!, count: $0.count) }
                Darwin.close(fd)
                return
            }
            if serveStaticFile(fd: fd, root: root, requestPath: cleanPath) {
                Darwin.close(fd)
                return
            }
        }

        let notFound = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        let nfBytes = Array(notFound.utf8)
        _ = nfBytes.withUnsafeBytes { writeAll(fd: fd, ptr: $0.baseAddress!, count: $0.count) }
        Darwin.close(fd)
    }

    private func isAllowedOrigin(_ origin: String) -> Bool {
        if origin.hasPrefix("chrome-extension://") { return true }
        guard webRoot != nil else { return false }
        let p = actualPort
        return origin == "http://127.0.0.1:\(p)"
            || origin == "http://localhost:\(p)"
            || origin == "http://\(host):\(p)"
    }

    private func serveStaticFile(fd: Int32, root: URL, requestPath: String) -> Bool {
        guard let decoded = requestPath.removingPercentEncoding else { return false }
        let trimmed = decoded.hasPrefix("/") ? String(decoded.dropFirst()) : decoded
        guard !trimmed.isEmpty, !trimmed.contains("\0") else { return false }
        let candidate = root.appendingPathComponent(trimmed).standardizedFileURL
        let rootPrefix = root.path.hasSuffix("/") ? root.path : root.path + "/"
        guard candidate.path.hasPrefix(rootPrefix) else { return false }
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: candidate.path, isDirectory: &isDir), !isDir.boolValue,
              let fileData = try? Data(contentsOf: candidate)
        else { return false }

        let mime = Self.mimeType(for: candidate.pathExtension.lowercased())
        let hdr = "HTTP/1.1 200 OK\r\n" +
            "Content-Type: \(mime)\r\n" +
            "Content-Length: \(fileData.count)\r\n" +
            "Cache-Control: no-cache\r\n" +
            "Connection: close\r\n\r\n"
        var out = Data(hdr.utf8)
        out.append(fileData)
        _ = out.withUnsafeBytes { writeAll(fd: fd, ptr: $0.baseAddress!, count: $0.count) }
        return true
    }

    private static func mimeType(for ext: String) -> String {
        switch ext {
        case "html", "htm": return "text/html; charset=utf-8"
        case "js", "mjs": return "text/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json": return "application/json; charset=utf-8"
        case "png": return "image/png"
        case "svg": return "image/svg+xml"
        case "ico": return "image/x-icon"
        case "wasm": return "application/wasm"
        default: return "application/octet-stream"
        }
    }

    private static func constantTimeEqual(_ a: String, _ b: String) -> Bool {
        let ab = Array(a.utf8)
        let bb = Array(b.utf8)
        guard ab.count == bb.count else { return false }
        var diff: UInt8 = 0
        for i in 0..<ab.count { diff |= ab[i] ^ bb[i] }
        return diff == 0
    }

    private func runWebSocketLoop(
        conn: WebSocketConnection,
        initialBytes: Data,
        callbacks: (onText: (String) -> Void, onBinary: (Data) -> Void, onClose: () -> Void)
    ) {
        var pending = Array(initialBytes)
        var pendingOffset = 0

        func pull(_ count: Int) -> [UInt8]? {
            var out = [UInt8]()
            out.reserveCapacity(count)
            if pendingOffset < pending.count {
                let take = min(count, pending.count - pendingOffset)
                out.append(contentsOf: pending[pendingOffset..<(pendingOffset + take)])
                pendingOffset += take
                if pendingOffset == pending.count {
                    pending.removeAll(keepingCapacity: false)
                    pendingOffset = 0
                }
            }
            let remaining = count - out.count
            if remaining > 0 {
                var extra: [UInt8] = []
                guard readExact(fd: conn.fd, into: &extra, count: remaining) else { return nil }
                out.append(contentsOf: extra)
            }
            return out
        }

        var fragOpcode: UInt8 = 0
        var fragPayload = Data()

        while !conn.isClosed {
            guard let hdr = pull(2) else { break }
            let fin = (hdr[0] & 0x80) != 0
            let opcode = hdr[0] & 0x0F
            let masked = (hdr[1] & 0x80) != 0
            var payloadLen = UInt64(hdr[1] & 0x7F)

            if payloadLen == 126 {
                guard let ext = pull(2) else { break }
                payloadLen = (UInt64(ext[0]) << 8) | UInt64(ext[1])
            } else if payloadLen == 127 {
                guard let ext = pull(8) else { break }
                payloadLen = 0
                for b in ext { payloadLen = (payloadLen << 8) | UInt64(b) }
            }

            // Cap single frame size at 4 MB
            if payloadLen > 4 * 1024 * 1024 { break }

            var maskKey: [UInt8] = []
            if masked {
                guard let mk = pull(4) else { break }
                maskKey = mk
            }

            var payload: [UInt8] = []
            if payloadLen > 0 {
                guard let p = pull(Int(payloadLen)) else { break }
                payload = p
                if masked {
                    for i in 0..<payload.count {
                        payload[i] ^= maskKey[i & 3]
                    }
                }
            }

            switch opcode {
            case 0x8: // Close
                return
            case 0x9: // Ping
                conn.sendPong(Data(payload))
            case 0xA: // Pong
                continue
            case 0x1, 0x2:
                if fin {
                    if opcode == 0x1 {
                        if let str = String(bytes: payload, encoding: .utf8) {
                            callbacks.onText(str)
                        }
                    } else {
                        callbacks.onBinary(Data(payload))
                    }
                } else {
                    fragOpcode = opcode
                    fragPayload = Data(payload)
                }
            case 0x0: // Continuation
                fragPayload.append(contentsOf: payload)
                if fin {
                    if fragOpcode == 0x1 {
                        if let str = String(data: fragPayload, encoding: .utf8) {
                            callbacks.onText(str)
                        }
                    } else if fragOpcode == 0x2 {
                        callbacks.onBinary(fragPayload)
                    }
                    fragOpcode = 0
                    fragPayload.removeAll(keepingCapacity: false)
                }
            default:
                continue
            }
        }
    }
}
