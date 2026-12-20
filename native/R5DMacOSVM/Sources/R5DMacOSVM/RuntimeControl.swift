import Darwin
import Foundation

struct RuntimeResponse: Codable, Sendable {
    var ok: Bool
    var state: String?
    var pid: Int32?
    var accepted: Bool?
    var message: String?
}

private struct RuntimeRequest: Codable {
    var command: String
}

private final class RuntimeResponseBox: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: RuntimeResponse?

    func store(_ response: RuntimeResponse) {
        lock.lock()
        stored = response
        lock.unlock()
    }

    func load() -> RuntimeResponse? {
        lock.lock()
        defer { lock.unlock() }
        return stored
    }
}

enum RuntimeSocketIO {
    static let maximumMessageBytes = 4_096

    static func configure(_ descriptor: Int32, blocking: Bool, receiveTimeoutSeconds: Int = 6) throws {
        var enabled: Int32 = 1
        guard setsockopt(
            descriptor,
            SOL_SOCKET,
            SO_NOSIGPIPE,
            &enabled,
            socklen_t(MemoryLayout.size(ofValue: enabled))
        ) == 0 else {
            throw posix("protect runtime control socket from SIGPIPE")
        }

        if blocking {
            let flags = fcntl(descriptor, F_GETFL)
            guard flags >= 0, fcntl(descriptor, F_SETFL, flags & ~O_NONBLOCK) == 0 else {
                throw posix("make runtime control connection blocking")
            }
        }

        var timeout = timeval(tv_sec: receiveTimeoutSeconds, tv_usec: 0)
        guard setsockopt(
            descriptor,
            SOL_SOCKET,
            SO_RCVTIMEO,
            &timeout,
            socklen_t(MemoryLayout.size(ofValue: timeout))
        ) == 0 else {
            throw posix("set runtime control receive timeout")
        }
    }

    static func readMessage(from descriptor: Int32) throws -> Data {
        var response = Data()
        var buffer = [UInt8](repeating: 0, count: 1_024)
        while response.count < maximumMessageBytes {
            let remaining = maximumMessageBytes - response.count
            let count = Darwin.read(descriptor, &buffer, min(buffer.count, remaining))
            if count > 0 {
                response.append(contentsOf: buffer.prefix(Int(count)))
                continue
            }
            if count == 0 { return response }
            if errno == EINTR { continue }
            throw posix("read runtime control message")
        }
        throw VMError.runtime("Runtime control message exceeded \(maximumMessageBytes) bytes.")
    }

    static func writeMessage(_ data: Data, to descriptor: Int32) throws {
        try data.withUnsafeBytes { bytes in
            guard let base = bytes.baseAddress else { return }
            var offset = 0
            while offset < bytes.count {
                let written = Darwin.write(descriptor, base.advanced(by: offset), bytes.count - offset)
                if written > 0 {
                    offset += written
                    continue
                }
                if written < 0, errno == EINTR { continue }
                throw posix("write runtime control message")
            }
        }
    }

    private static func posix(_ operation: String) -> VMError {
        .runtime("Could not \(operation): \(String(cString: strerror(errno))).")
    }
}

final class RuntimeControlServer: @unchecked Sendable {
    typealias Handler = @MainActor @Sendable (String) -> RuntimeResponse

    private let socketURL: URL
    private let handler: Handler
    private let queue = DispatchQueue(label: "dev.octomerge.macos-vm.control")
    private var descriptor: Int32 = -1
    private var source: DispatchSourceRead?

    init(socketURL: URL, handler: @escaping Handler) {
        self.socketURL = socketURL
        self.handler = handler
    }

    func start() throws {
        try? FileManager.default.removeItem(at: socketURL)
        descriptor = socket(AF_UNIX, SOCK_STREAM, 0)
        guard descriptor >= 0 else { throw posix("create control socket") }
        _ = fcntl(descriptor, F_SETFD, FD_CLOEXEC)
        let currentFlags = fcntl(descriptor, F_GETFL)
        guard currentFlags >= 0, fcntl(descriptor, F_SETFL, currentFlags | O_NONBLOCK) == 0 else {
            let error = posix("make control socket nonblocking")
            close(descriptor)
            descriptor = -1
            throw error
        }

        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(socketURL.path.utf8CString)
        guard bytes.count <= MemoryLayout.size(ofValue: address.sun_path) else {
            close(descriptor)
            descriptor = -1
            throw VMError.runtime("Runtime control socket path is too long: \(socketURL.path)")
        }
        withUnsafeMutablePointer(to: &address.sun_path) { pointer in
            pointer.withMemoryRebound(to: CChar.self, capacity: bytes.count) { target in
                for (index, byte) in bytes.enumerated() { target[index] = byte }
            }
        }
        let length = socklen_t(MemoryLayout<sa_family_t>.size + bytes.count)
        let bindResult = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(descriptor, $0, length) }
        }
        guard bindResult == 0 else {
            let error = posix("bind control socket")
            close(descriptor)
            descriptor = -1
            throw error
        }
        guard chmod(socketURL.path, 0o600) == 0 else {
            let error = posix("protect control socket")
            close(descriptor)
            descriptor = -1
            throw error
        }
        guard listen(descriptor, 8) == 0 else {
            let error = posix("listen on control socket")
            close(descriptor)
            descriptor = -1
            throw error
        }
        let source = DispatchSource.makeReadSource(fileDescriptor: descriptor, queue: queue)
        source.setEventHandler { [weak self] in self?.acceptConnections() }
        source.setCancelHandler { [descriptor] in close(descriptor) }
        self.source = source
        source.resume()
    }

    func stop() {
        source?.cancel()
        source = nil
        descriptor = -1
        try? FileManager.default.removeItem(at: socketURL)
    }

    deinit { stop() }

    private func acceptConnections() {
        while true {
            let client = accept(descriptor, nil, nil)
            if client < 0 {
                if errno == EAGAIN || errno == EWOULDBLOCK { return }
                return
            }
            do {
                // Accepted descriptors can inherit O_NONBLOCK from the listener. A client is
                // allowed to connect before its small request has reached the socket, so make
                // this connection blocking with a finite timeout before attempting the read.
                try RuntimeSocketIO.configure(client, blocking: true)
                handle(client)
            } catch {
                close(client)
            }
        }
    }

    private func handle(_ client: Int32) {
        defer { close(client) }
        let request: RuntimeRequest
        do {
            let data = try RuntimeSocketIO.readMessage(from: client)
            guard !data.isEmpty else { return }
            request = try JSONDecoder().decode(RuntimeRequest.self, from: data)
        } catch {
            write(RuntimeResponse(ok: false, message: "Invalid control request."), to: client)
            return
        }
        let semaphore = DispatchSemaphore(value: 0)
        let box = RuntimeResponseBox()
        Task { @MainActor [handler] in
            box.store(handler(request.command))
            semaphore.signal()
        }
        if semaphore.wait(timeout: .now() + 5) == .success, let response = box.load() {
            write(response, to: client)
        } else {
            write(RuntimeResponse(ok: false, message: "Control request timed out."), to: client)
        }
    }

    private func write(_ response: RuntimeResponse, to descriptor: Int32) {
        guard var data = try? JSONEncoder().encode(response) else { return }
        data.append(0x0A)
        try? RuntimeSocketIO.writeMessage(data, to: descriptor)
    }

    private func posix(_ operation: String) -> VMError {
        .runtime("Could not \(operation): \(String(cString: strerror(errno))).")
    }
}

enum RuntimeControlClient {
    static func request(
        socketURL: URL,
        command: String,
        afterConnect: (() -> Void)? = nil
    ) throws -> RuntimeResponse {
        let descriptor = socket(AF_UNIX, SOCK_STREAM, 0)
        guard descriptor >= 0 else { throw VMError.runtime("Could not create control client socket.") }
        defer { close(descriptor) }
        try RuntimeSocketIO.configure(descriptor, blocking: true)
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(socketURL.path.utf8CString)
        guard bytes.count <= MemoryLayout.size(ofValue: address.sun_path) else {
            throw VMError.runtime("Runtime control socket path is too long.")
        }
        withUnsafeMutablePointer(to: &address.sun_path) { pointer in
            pointer.withMemoryRebound(to: CChar.self, capacity: bytes.count) { target in
                for (index, byte) in bytes.enumerated() { target[index] = byte }
            }
        }
        let length = socklen_t(MemoryLayout<sa_family_t>.size + bytes.count)
        let result = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(descriptor, $0, length) }
        }
        guard result == 0 else {
            throw VMError.runtime("VM control socket is unavailable; the runner may have exited unexpectedly.")
        }
        afterConnect?()
        let data = try JSONEncoder().encode(RuntimeRequest(command: command))
        try RuntimeSocketIO.writeMessage(data, to: descriptor)
        _ = shutdown(descriptor, SHUT_WR)
        let response = try RuntimeSocketIO.readMessage(from: descriptor)
        guard !response.isEmpty else { throw VMError.runtime("VM runner returned an empty control response.") }
        return try JSONDecoder().decode(RuntimeResponse.self, from: response)
    }
}
