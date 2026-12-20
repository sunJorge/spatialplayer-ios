import Foundation
import Network

/**
 * EvalLoopbackClipServer — Lightweight RFC-7233 Byte-Range Loopback HTTP Server (127.0.0.1)
 * for Firebase Test Lab iOS Game Loop evaluation (`firebase-game-loop://`).
 *
 * Serves staged public benchmark clips from `Documents/spatial_eval_clips/` (strictly gated by
 * `^(ct_|n3dv_|synth_|bench_)` per GEMINI.md §0) and persists uploaded PNG/JSON artifacts into
 * `Documents/GameLoopResults/` for automatic FTL `--directories-to-pull` collection.
 */
/// Eval-only shared link model: every .mp4 chunk reserves time on one simulated WAN link (all connections share it),
/// so cold-network first play (staging download vs AVPlayer fallback) can be measured on GCP devices.
final class EvalBandwidthPacer: @unchecked Sendable {
    private let lock = NSLock()
    private var nextFreeAt: TimeInterval = 0
    private let bytesPerSec: Double

    init(mbps: Double) {
        self.bytesPerSec = max(mbps, 0.1) * 1_000_000.0 / 8.0
    }

    /// Seconds to wait before handing `bytes` to the socket, as if they crossed the shared link.
    func reserve(_ bytes: Int) -> Double {
        lock.lock()
        defer { lock.unlock() }
        let now = ProcessInfo.processInfo.systemUptime
        let start = max(now, nextFreeAt)
        nextFreeAt = start + Double(bytes) / bytesPerSec
        return max(0.0, nextFreeAt - now)
    }
}

public final class EvalLoopbackClipServer: @unchecked Sendable {

    private static let streamChunkBytes = 256 * 1024

    /// Eval-only: simulated WAN bandwidth for .mp4 responses (eval_config.json `mediaThrottleMbps`); nil = unthrottled.
    public var mediaThrottleMbps: Double? = nil
    private var mediaPacer: EvalBandwidthPacer? = nil

    private let clipsRoot: URL
    private let outputRoot: URL
    private let stateLock = NSLock()
    private var listener: NWListener?
    private var boundPort: UInt16 = 0
    private var nextConnId: Int64 = 0
    private var activeConnections: [Int64: EvalConnectionHandler] = [:]

    private let listenerQueue = DispatchQueue(
        label: "com.antigravity.spatialplayer.evalserver.listener",
        qos: .userInitiated
    )

    public var port: UInt16 {
        stateLock.lock()
        defer { stateLock.unlock() }
        return boundPort
    }

    public var baseUrl: String {
        return "http://127.0.0.1:\(port)"
    }

    public init(clipsRoot: URL, outputRoot: URL) {
        self.clipsRoot = clipsRoot
        self.outputRoot = outputRoot
    }

    deinit {
        stop()
    }

    public static func isPublicBenchmarkClipId(_ rawId: String) -> Bool {
        let trimmed = rawId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.contains(".."),
              !trimmed.contains("/"),
              !trimmed.contains("\\") else {
            return false
        }
        return trimmed.range(of: "^(ct_|n3dv_|synth_|bench_)[a-z0-9._-]+$", options: [.regularExpression, .caseInsensitive]) != nil
    }

    public func start() throws -> UInt16 {
        if let mbps = mediaThrottleMbps, mbps > 0 {
            mediaPacer = EvalBandwidthPacer(mbps: mbps)
        }
        try FileManager.default.createDirectory(at: outputRoot, withIntermediateDirectories: true)

        stateLock.lock()
        if listener != nil && boundPort > 0 {
            let existing = boundPort
            stateLock.unlock()
            return existing
        }
        stateLock.unlock()

        let params = NWParameters.tcp
        params.allowLocalEndpointReuse = true
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(IPv4Address.loopback), port: .any)

        let newListener = try NWListener(using: params)
        let latch = EvalListenerLatch()

        newListener.stateUpdateHandler = { [weak self, weak newListener] state in
            switch state {
            case .ready:
                let p = newListener?.port?.rawValue ?? 0
                if p > 0 {
                    latch.complete(port: p, error: nil)
                } else {
                    latch.complete(
                        port: 0,
                        error: NSError(
                            domain: "EvalLoopbackClipServer",
                            code: -1,
                            userInfo: [NSLocalizedDescriptionKey: "NWListener ready without port"]
                        )
                    )
                }
            case .failed(let err):
                latch.complete(port: 0, error: err)
                if let self = self, let failed = newListener {
                    self.clearListenerIfCurrent(failed)
                }
            case .cancelled:
                latch.complete(
                    port: 0,
                    error: NSError(
                        domain: "EvalLoopbackClipServer",
                        code: -2,
                        userInfo: [NSLocalizedDescriptionKey: "NWListener cancelled"]
                    )
                )
                if let self = self, let cancelled = newListener {
                    self.clearListenerIfCurrent(cancelled)
                }
            default:
                break
            }
        }

        newListener.newConnectionHandler = { [weak self] conn in
            self?.acceptConnection(conn)
        }
        newListener.start(queue: listenerQueue)

        let outcome = latch.wait(timeoutSeconds: 3.0)
        if outcome.timedOut {
            newListener.cancel()
            throw NSError(
                domain: "EvalLoopbackClipServer",
                code: -3,
                userInfo: [NSLocalizedDescriptionKey: "Timed out starting EvalLoopbackClipServer"]
            )
        }
        if let err = outcome.error {
            newListener.cancel()
            throw err
        }
        guard outcome.port > 0 else {
            newListener.cancel()
            throw NSError(
                domain: "EvalLoopbackClipServer",
                code: -4,
                userInfo: [NSLocalizedDescriptionKey: "Invalid port"]
            )
        }

        stateLock.lock()
        let prior = listener
        listener = newListener
        boundPort = outcome.port
        stateLock.unlock()
        prior?.cancel()

        return outcome.port
    }

    public func stop() {
        stateLock.lock()
        let cur = listener
        listener = nil
        boundPort = 0
        let conns = Array(activeConnections.values)
        activeConnections.removeAll()
        stateLock.unlock()

        cur?.cancel()
        for c in conns {
            c.cancelFromOwner()
        }
    }

    private func clearListenerIfCurrent(_ candidate: NWListener) {
        stateLock.lock()
        if listener === candidate {
            listener = nil
            boundPort = 0
        }
        stateLock.unlock()
    }

    private func acceptConnection(_ conn: NWConnection) {
        stateLock.lock()
        nextConnId &+= 1
        let cid = nextConnId
        let handler = EvalConnectionHandler(
            id: cid,
            connection: conn,
            clipsRoot: clipsRoot,
            outputRoot: outputRoot,
            chunkBytes: EvalLoopbackClipServer.streamChunkBytes,
            mediaPacer: mediaPacer
        ) { [weak self] finishedId in
            self?.stateLock.lock()
            self?.activeConnections.removeValue(forKey: finishedId)
            self?.stateLock.unlock()
        }
        activeConnections[cid] = handler
        stateLock.unlock()
        handler.start()
    }
}

private final class EvalListenerLatch: @unchecked Sendable {
    private let lock = NSLock()
    private let sem = DispatchSemaphore(value: 0)
    private var signaled: Bool = false
    private var port: UInt16 = 0
    private var error: Error? = nil

    func complete(port: UInt16, error: Error?) {
        lock.lock()
        let first = !signaled
        if first {
            signaled = true
            self.port = port
            self.error = error
        }
        lock.unlock()
        if first { sem.signal() }
    }

    func wait(timeoutSeconds: Double) -> (timedOut: Bool, port: UInt16, error: Error?) {
        let res = sem.wait(timeout: .now() + timeoutSeconds)
        lock.lock()
        let p = port
        let e = error
        lock.unlock()
        return (res == .timedOut, p, e)
    }
}

private final class EvalConnectionHandler: @unchecked Sendable {
    private static let headerTerminator = Data([0x0D, 0x0A, 0x0D, 0x0A])
    private static let maxHeaderBytes = 64 * 1024
    private static let maxBodyBytes = 32 * 1024 * 1024

    private let id: Int64
    private let connection: NWConnection
    private let clipsRoot: URL
    private let outputRoot: URL
    private let chunkBytes: Int
    private let mediaPacer: EvalBandwidthPacer?
    private var pacingThisResponse: Bool = false
    private let onFinished: (Int64) -> Void
    private let connQueue: DispatchQueue

    private var requestBuffer = Data()
    private var parsedHeaderEnd: Int? = nil
    private var parsedMethod: String = ""
    private var parsedTarget: String = ""
    private var parsedHeaders: [String: String] = [:]
    private var expectedBodyLength: Int = 0
    private var dispatched: Bool = false
    private var closed: Bool = false

    init(
        id: Int64,
        connection: NWConnection,
        clipsRoot: URL,
        outputRoot: URL,
        chunkBytes: Int,
        mediaPacer: EvalBandwidthPacer? = nil,
        onFinished: @escaping (Int64) -> Void
    ) {
        self.id = id
        self.connection = connection
        self.clipsRoot = clipsRoot
        self.outputRoot = outputRoot
        self.chunkBytes = chunkBytes
        self.mediaPacer = mediaPacer
        self.onFinished = onFinished
        self.connQueue = DispatchQueue(
            label: "com.antigravity.spatialplayer.evalserver.conn.\(id)",
            qos: .userInitiated
        )
    }

    func start() {
        connection.stateUpdateHandler = { [weak self] state in
            switch state {
            case .ready:
                self?.receiveNext()
            case .failed, .cancelled:
                self?.closeAndCleanup()
            default:
                break
            }
        }
        connection.start(queue: connQueue)
    }

    func cancelFromOwner() {
        connQueue.async { [weak self] in
            self?.closeAndCleanup()
        }
    }

    private func receiveNext() {
        guard !closed, !dispatched else { return }
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
            guard let self = self, !self.closed, !self.dispatched else { return }
            if let d = data, !d.isEmpty {
                self.requestBuffer.append(d)
            }
            if self.parsedHeaderEnd == nil {
                if let range = self.requestBuffer.range(of: EvalConnectionHandler.headerTerminator) {
                    let hdrData = self.requestBuffer.subdata(in: 0..<range.lowerBound)
                    self.parsedHeaderEnd = range.upperBound
                    guard self.parseHeaders(hdrData) else {
                        self.sendSimpleResponse(status: 400, reason: "Bad Request", contentType: "application/json", body: Data("{\"ok\":false}".utf8))
                        return
                    }
                    if self.expectedBodyLength > EvalConnectionHandler.maxBodyBytes {
                        self.sendSimpleResponse(status: 413, reason: "Payload Too Large", contentType: "application/json", body: Data("{\"ok\":false}".utf8))
                        return
                    }
                    if self.parsedHeaders["expect"]?.lowercased() == "100-continue" {
                        self.connection.send(
                            content: Data("HTTP/1.1 100 Continue\r\n\r\n".utf8),
                            contentContext: .defaultMessage,
                            isComplete: true,
                            completion: .contentProcessed { _ in }
                        )
                    }
                } else {
                    if self.requestBuffer.count > EvalConnectionHandler.maxHeaderBytes {
                        self.sendSimpleResponse(status: 431, reason: "Request Header Fields Too Large", contentType: "text/plain", body: Data("Header too large".utf8))
                        return
                    }
                    if isComplete || error != nil {
                        self.closeAndCleanup()
                        return
                    }
                    self.receiveNext()
                    return
                }
            }

            guard let bodyStart = self.parsedHeaderEnd else { return }
            let avail = self.requestBuffer.count - bodyStart
            if avail < self.expectedBodyLength {
                if isComplete || error != nil {
                    self.sendSimpleResponse(status: 400, reason: "Bad Request", contentType: "application/json", body: Data("{\"ok\":false}".utf8))
                    return
                }
                self.receiveNext()
                return
            }

            let bodyData: Data
            if self.expectedBodyLength > 0 {
                bodyData = self.requestBuffer.subdata(in: bodyStart..<(bodyStart + self.expectedBodyLength))
            } else {
                bodyData = Data()
            }
            self.requestBuffer.removeAll(keepingCapacity: false)
            self.dispatched = true
            self.handleRequest(method: self.parsedMethod, target: self.parsedTarget, headers: self.parsedHeaders, body: bodyData)
        }
    }

    private func parseHeaders(_ data: Data) -> Bool {
        guard let str = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .isoLatin1),
              !str.isEmpty else {
            return false
        }
        let lines = str.components(separatedBy: "\r\n")
        guard let reqLine = lines.first, !reqLine.isEmpty else { return false }
        let parts = reqLine.split(separator: " ", omittingEmptySubsequences: true)
        guard parts.count >= 2 else { return false }
        parsedMethod = String(parts[0]).uppercased()
        parsedTarget = String(parts[1])
        var map: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            let k = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            let v = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            if !k.isEmpty { map[k] = v }
        }
        parsedHeaders = map
        if let lenStr = map["content-length"] {
            guard let len = Int(lenStr), len >= 0 else { return false }
            expectedBodyLength = len
        } else {
            expectedBodyLength = 0
        }
        return true
    }

    private var statsPath: String = ""

    private func handleRequest(method: String, target: String, headers: [String: String], body: Data) {
        statsPath = "\(method) " + (target.split(separator: "?").first.map(String.init) ?? target)
        if method == "OPTIONS" {
            sendSimpleResponse(status: 204, reason: "No Content", contentType: "text/plain", body: Data())
            return
        }

        let comps = URLComponents(string: "http://127.0.0.1" + (target.hasPrefix("/") ? target : "/\(target)"))
        let pathOnly = comps?.path ?? target
        let queryItems = comps?.queryItems ?? []
        let headOnly = (method == "HEAD")

        if method == "POST" && pathOnly == "/_eval_artifact" {
            let rawName = (queryItems.first(where: { $0.name == "name" })?.value ?? "")
                .replacingOccurrences(of: "\\", with: "/")
                .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            guard !rawName.isEmpty, !rawName.contains("..") else {
                NSLog("[EvalLoopback] POST /_eval_artifact invalid name: \(rawName)")
                sendSimpleResponse(status: 400, reason: "Bad Request", contentType: "application/json", body: Data("{\"ok\":false,\"error\":\"invalid name\"}".utf8))
                return
            }
            let outRootStd = outputRoot.standardizedFileURL.path
            let outPrefix = outRootStd.hasSuffix("/") ? outRootStd : (outRootStd + "/")
            let dstUrl = outputRoot.appendingPathComponent(rawName).standardizedFileURL
            guard dstUrl.path.hasPrefix(outPrefix) else {
                NSLog("[EvalLoopback] POST /_eval_artifact forbidden path: \(dstUrl.path) vs \(outPrefix)")
                sendSimpleResponse(status: 403, reason: "Forbidden", contentType: "application/json", body: Data("{\"ok\":false}".utf8))
                return
            }
            do {
                try FileManager.default.createDirectory(at: dstUrl.deletingLastPathComponent(), withIntermediateDirectories: true)
                try body.write(to: dstUrl, options: .atomic)
                NSLog("[EvalLoopback] Saved artifact \(rawName) (\(body.count) bytes) -> \(dstUrl.path)")
                let respObj: [String: Any] = ["ok": true, "bytes": body.count, "path": rawName]
                let respData = (try? JSONSerialization.data(withJSONObject: respObj)) ?? Data("{\"ok\":true}".utf8)
                sendSimpleResponse(status: 200, reason: "OK", contentType: "application/json; charset=utf-8", body: respData)
            } catch {
                NSLog("[EvalLoopback] Failed writing artifact \(rawName): \(error.localizedDescription)")
                sendSimpleResponse(status: 500, reason: "Internal Server Error", contentType: "application/json", body: Data("{\"ok\":false}".utf8))
            }
            return
        }

        if pathOnly == "/api/spatial/ping" {
            let data = Data("{\"ok\":true,\"service\":\"gcp_eval_loopback_ios\",\"micro6dof\":true}".utf8)
            sendSimpleResponse(status: 200, reason: "OK", contentType: "application/json; charset=utf-8", body: data, headOnly: headOnly)
            return
        }

        if pathOnly == "/api/micro6dof/library" {
            let libUrl = clipsRoot.appendingPathComponent("library.json")
            guard let raw = try? Data(contentsOf: libUrl) else {
                sendSimpleResponse(status: 404, reason: "Not Found", contentType: "application/json", body: Data("{\"ok\":false,\"error\":\"library.json missing\"}".utf8))
                return
            }
            sendSimpleResponse(status: 200, reason: "OK", contentType: "application/json; charset=utf-8", body: raw, headOnly: headOnly)
            return
        }

        if pathOnly.hasPrefix("/api/micro6dof/clip/") {
            let rawClipId = String(pathOnly.dropFirst("/api/micro6dof/clip/".count))
            let clipId = rawClipId.removingPercentEncoding ?? rawClipId
            guard EvalLoopbackClipServer.isPublicBenchmarkClipId(clipId) else {
                sendSimpleResponse(status: 403, reason: "Forbidden", contentType: "application/json", body: Data("{\"ok\":false,\"error\":\"PRIVACY_GUARD\"}".utf8))
                return
            }
            let libUrl = clipsRoot.appendingPathComponent("library.json")
            if let raw = try? Data(contentsOf: libUrl),
               let root = try? JSONSerialization.jsonObject(with: raw) as? [String: Any],
               let arr = root["clips"] as? [[String: Any]] {
                for item in arr {
                    let id = (item["id"] as? String) ?? (item["clip_id"] as? String) ?? ""
                    if id == clipId {
                        let respObj: [String: Any] = ["ok": true, "clip": item]
                        if let respData = try? JSONSerialization.data(withJSONObject: respObj) {
                            sendSimpleResponse(status: 200, reason: "OK", contentType: "application/json; charset=utf-8", body: respData, headOnly: headOnly)
                            return
                        }
                    }
                }
            }
            sendSimpleResponse(status: 404, reason: "Not Found", contentType: "application/json", body: Data("{\"ok\":false,\"error\":\"clip not found\"}".utf8))
            return
        }

        if (method == "GET" || method == "HEAD") && pathOnly.hasPrefix("/spatial/micro6dof/assets/") {
            let rawRel = String(pathOnly.dropFirst("/spatial/micro6dof/assets/".count))
            let parts = rawRel.split(separator: "/").map { $0.removingPercentEncoding ?? String($0) }.filter { !$0.isEmpty }
            guard !parts.isEmpty,
                  !parts.contains(".."),
                  !parts.contains(".") else {
                sendSimpleResponse(status: 403, reason: "Forbidden", contentType: "text/plain", body: Data("Forbidden".utf8))
                return
            }
            let cleanRel = parts.joined(separator: "/")
            var candidateRoots: [URL] = [
                clipsRoot.appendingPathComponent("_eval_room_assets", isDirectory: true)
            ]
            if let bundleRes = Bundle.main.resourceURL {
                candidateRoots.append(bundleRes.appendingPathComponent("public/spatial/micro6dof/assets", isDirectory: true))
            }
            for baseRoot in candidateRoots {
                let rootStd = baseRoot.standardizedFileURL.path
                let rootPrefix = rootStd.hasSuffix("/") ? rootStd : (rootStd + "/")
                let fileUrl = baseRoot.appendingPathComponent(cleanRel).standardizedFileURL
                var isDir: ObjCBool = false
                if fileUrl.path.hasPrefix(rootPrefix),
                   FileManager.default.fileExists(atPath: fileUrl.path, isDirectory: &isDir),
                   !isDir.boolValue {
                    serveRangeFile(url: fileUrl, rangeHeader: headers["range"], headOnly: headOnly)
                    return
                }
            }
            sendSimpleResponse(status: 404, reason: "Not Found", contentType: "text/plain", body: Data("Not Found".utf8))
            return
        }

        var mediaRel: String? = nil
        if pathOnly.hasPrefix("/spatial_library/") {
            mediaRel = String(pathOnly.dropFirst("/spatial_library/".count))
        } else if pathOnly.hasPrefix("/api/micro6dof/media/") {
            mediaRel = String(pathOnly.dropFirst("/api/micro6dof/media/".count))
        }
        if let rel = mediaRel {
            let parts = rel.split(separator: "/").map { $0.removingPercentEncoding ?? String($0) }.filter { !$0.isEmpty }
            guard let firstPart = parts.first,
                  !parts.contains(".."),
                  EvalLoopbackClipServer.isPublicBenchmarkClipId(firstPart) else {
                sendSimpleResponse(status: 403, reason: "Forbidden", contentType: "text/plain", body: Data("Forbidden".utf8))
                return
            }
            let cleanRel = parts.joined(separator: "/")
            let clipsStd = clipsRoot.standardizedFileURL.path
            let clipsPrefix = clipsStd.hasSuffix("/") ? clipsStd : (clipsStd + "/")
            let fileUrl = clipsRoot.appendingPathComponent(cleanRel).standardizedFileURL
            var isDir: ObjCBool = false
            guard fileUrl.path.hasPrefix(clipsPrefix),
                  FileManager.default.fileExists(atPath: fileUrl.path, isDirectory: &isDir),
                  !isDir.boolValue else {
                sendSimpleResponse(status: 404, reason: "Not Found", contentType: "text/plain", body: Data("Not Found".utf8))
                return
            }
            serveRangeFile(url: fileUrl, rangeHeader: headers["range"], headOnly: headOnly)
            return
        }

        sendSimpleResponse(status: 404, reason: "Not Found", contentType: "text/plain", body: Data("Not Found".utf8))
    }

    private func serveRangeFile(url: URL, rangeHeader: String?, headOnly: Bool) {
        pacingThisResponse = (mediaPacer != nil) && url.pathExtension.lowercased() == "mp4"
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
              let sizeNum = attrs[.size] as? NSNumber else {
            sendSimpleResponse(status: 404, reason: "Not Found", contentType: "text/plain", body: Data("Not Found".utf8))
            return
        }
        let total = sizeNum.int64Value
        var start: Int64 = 0
        var end: Int64 = max(0, total - 1)
        var statusCode = 200
        var reason = "OK"
        var contentRangeLine: String? = nil

        if let rawRange = rangeHeader?.trimmingCharacters(in: .whitespacesAndNewlines),
           rawRange.lowercased().hasPrefix("bytes=") {
            let spec = String(rawRange.dropFirst(6)).split(separator: ",").first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
            let parts = spec.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
            if parts.count == 2 {
                let sStr = parts[0].trimmingCharacters(in: .whitespaces)
                let eStr = parts[1].trimmingCharacters(in: .whitespaces)
                var valid = false
                if sStr.isEmpty {
                    if let suf = Int64(eStr), suf > 0, total > 0 {
                        start = max(0, total - suf)
                        end = total - 1
                        valid = true
                    }
                } else if let ps = Int64(sStr), ps >= 0, ps < total {
                    if eStr.isEmpty {
                        start = ps
                        end = total - 1
                        valid = true
                    } else if let pe = Int64(eStr), pe >= ps {
                        start = ps
                        end = min(pe, total - 1)
                        valid = true
                    }
                }
                if valid {
                    statusCode = 206
                    reason = "Partial Content"
                    contentRangeLine = "Content-Range: bytes \(start)-\(end)/\(total)"
                } else {
                    let hdrs = [
                        "HTTP/1.1 416 Range Not Satisfiable",
                        "Content-Range: bytes */\(total)",
                        "Accept-Ranges: bytes",
                        "Access-Control-Allow-Origin: *",
                        "Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges",
                        "Content-Length: 0",
                        "Connection: close",
                        "",
                        ""
                    ].joined(separator: "\r\n")
                    sendFinalAndClose(Data(hdrs.utf8))
                    return
                }
            }
        }

        let sliceLen = total > 0 ? max(0, end - start + 1) : 0
        let mime = guessMime(url.lastPathComponent)
        var lines: [String] = [
            "HTTP/1.1 \(statusCode) \(reason)",
            "Content-Type: \(mime)",
            "Accept-Ranges: bytes",
            "Content-Length: \(sliceLen)",
            "Cache-Control: public, max-age=3600",
            "Access-Control-Allow-Origin: *",
            "Access-Control-Allow-Methods: GET, HEAD, POST, OPTIONS",
            "Access-Control-Allow-Headers: Range, Content-Type",
            "Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges",
            "Connection: close"
        ]
        if let cr = contentRangeLine {
            lines.insert(cr, at: 3)
        }
        lines.append("")
        lines.append("")
        let hdrData = Data(lines.joined(separator: "\r\n").utf8)

        if headOnly || sliceLen == 0 {
            sendFinalAndClose(hdrData)
            return
        }

        guard let fh = try? FileHandle(forReadingFrom: url) else {
            sendSimpleResponse(status: 500, reason: "Internal Server Error", contentType: "text/plain", body: Data("Read error".utf8))
            return
        }
        try? fh.seek(toOffset: UInt64(start))

        connection.send(
            content: hdrData,
            contentContext: .defaultMessage,
            isComplete: true,
            completion: .contentProcessed { [weak self] err in
                guard let self = self, err == nil, !self.closed else {
                    try? fh.close()
                    self?.closeAndCleanup()
                    return
                }
                self.sendNextFileChunk(fileHandle: fh, remaining: sliceLen)
            }
        )
    }

    private func sendNextFileChunk(fileHandle: FileHandle, remaining: Int64) {
        guard !closed else {
            try? fileHandle.close()
            return
        }
        guard remaining > 0 else {
            try? fileHandle.close()
            connection.send(
                content: nil,
                contentContext: .finalMessage,
                isComplete: true,
                completion: .contentProcessed { [weak self] _ in
                    self?.closeAndCleanup()
                }
            )
            return
        }
        let toRead = Int(min(Int64(chunkBytes), remaining))
        let chunkData = fileHandle.readData(ofLength: toRead)
        if chunkData.isEmpty {
            try? fileHandle.close()
            connection.send(
                content: nil,
                contentContext: .finalMessage,
                isComplete: true,
                completion: .contentProcessed { [weak self] _ in
                    self?.closeAndCleanup()
                }
            )
            return
        }
        let nextRem = remaining - Int64(chunkData.count)
        let isLast = nextRem <= 0
        if pacingThisResponse, let pacer = mediaPacer {
            let wait = pacer.reserve(chunkData.count)
            if wait > 0.0005 {
                connQueue.asyncAfter(deadline: .now() + wait) { [weak self] in
                    self?.sendFileChunkNow(fileHandle: fileHandle, chunkData: chunkData, nextRem: nextRem, isLast: isLast)
                }
                return
            }
        }
        sendFileChunkNow(fileHandle: fileHandle, chunkData: chunkData, nextRem: nextRem, isLast: isLast)
    }

    private func sendFileChunkNow(fileHandle: FileHandle, chunkData: Data, nextRem: Int64, isLast: Bool) {
        guard !closed else {
            try? fileHandle.close()
            return
        }
        connection.send(
            content: chunkData,
            contentContext: isLast ? .finalMessage : .defaultMessage,
            isComplete: true,
            completion: .contentProcessed { [weak self] err in
                guard let self = self else {
                    try? fileHandle.close()
                    return
                }
                if err != nil || self.closed || isLast {
                    try? fileHandle.close()
                    self.closeAndCleanup()
                    return
                }
                self.sendNextFileChunk(fileHandle: fileHandle, remaining: nextRem)
            }
        )
    }

    private func sendSimpleResponse(
        status: Int,
        reason: String,
        contentType: String,
        body: Data,
        headOnly: Bool = false
    ) {
        if status >= 400 {
            SpatialPerfCounters.noteHttpError(source: "eval_server", status: status, path: statsPath)
        }
        let hdrs = [
            "HTTP/1.1 \(status) \(reason)",
            "Content-Type: \(contentType)",
            "Content-Length: \(body.count)",
            "Access-Control-Allow-Origin: *",
            "Access-Control-Allow-Methods: GET, HEAD, POST, OPTIONS",
            "Access-Control-Allow-Headers: Range, Content-Type",
            "Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges",
            "Connection: close",
            "",
            ""
        ].joined(separator: "\r\n")
        var out = Data(hdrs.utf8)
        if !headOnly && !body.isEmpty {
            out.append(body)
        }
        sendFinalAndClose(out)
    }

    private func sendFinalAndClose(_ data: Data) {
        guard !closed else { return }
        connection.send(
            content: data,
            contentContext: .finalMessage,
            isComplete: true,
            completion: .contentProcessed { [weak self] _ in
                self?.closeAndCleanup()
            }
        )
    }

    private func closeAndCleanup() {
        guard !closed else { return }
        closed = true
        connection.stateUpdateHandler = nil
        connection.cancel()
        onFinished(id)
    }

    private func guessMime(_ name: String) -> String {
        let low = name.lowercased()
        if low.hasSuffix(".mp4") || low.hasSuffix(".m4v") { return "video/mp4" }
        if low.hasSuffix(".m4a") { return "audio/mp4" }
        if low.hasSuffix(".wav") { return "audio/wav" }
        if low.hasSuffix(".json") { return "application/json; charset=utf-8" }
        if low.hasSuffix(".png") { return "image/png" }
        if low.hasSuffix(".jpg") || low.hasSuffix(".jpeg") { return "image/jpeg" }
        if low.hasSuffix(".webp") { return "image/webp" }
        if low.hasSuffix(".glb") { return "model/gltf-binary" }
        if low.hasSuffix(".sm3d") || low.hasSuffix(".smav") || low.hasSuffix(".spz") { return "application/octet-stream" }
        return "application/octet-stream"
    }
}
