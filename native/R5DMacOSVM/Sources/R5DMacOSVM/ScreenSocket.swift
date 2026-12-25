import Darwin
import Foundation
@preconcurrency import Virtualization

/// The VM's own way to its screen, keyboard and pointer: a virtio socket that exists only between the VM and its window,
/// which programs in the VM reach through `guest-screen` (GuestScreen). It gives them what a person at the window has, and
/// nothing else: no file of this Mac, no other VM, no command that stops or changes this one.
///
/// A request is a line of JSON, and so is its answer; an answer with `bytes` is followed by that many bytes, a picture.
/// `hello` comes first, then any number of `kvm` requests, which are answered in order:
///
///     {"id":"1","hello":{"protocol":1}}
///     {"id":"2","kvm":{"input":[…],"settle":{"quietMilliseconds":300,"timeoutMilliseconds":3000},"text":{},"image":{"format":"png"}}}
///
/// Clients are served side by side: one that waits or looks holds up nobody, and one's input goes after another's (VMKVM).
@MainActor
final class ScreenSocket: NSObject, @preconcurrency VZVirtioSocketListenerDelegate {
    /// Where `guest-screen` connects to: OTTI on a phone's keys.
    nonisolated static let port: UInt32 = 6884
    /// More connections than this are refused.
    private static let maximumClients = 16

    private let context: ScreenClient.Context
    private let listener = VZVirtioSocketListener()
    private var clients: [ObjectIdentifier: ScreenClient] = [:]

    init(kvm: VMKVM, vmName: String, password: AccountPassword) {
        context = ScreenClient.Context(kvm: kvm, vmName: vmName, password: password)
        super.init()
        listener.delegate = self
    }

    func listen(on device: VZVirtioSocketDevice) {
        device.setSocketListener(listener, forPort: Self.port)
    }

    /// Ends all connections: the VM's window closes.
    func close() {
        for client in clients.values { client.hangUp() }
    }

    func listener(
        _ listener: VZVirtioSocketListener,
        shouldAcceptNewConnection connection: VZVirtioSocketConnection,
        from socketDevice: VZVirtioSocketDevice
    ) -> Bool {
        guard clients.count < Self.maximumClients else { return false }
        let client = ScreenClient(connection: connection, context: context)
        clients[ObjectIdentifier(client)] = client
        Task { @MainActor [weak self] in
            await client.serve()
            // Virtualization's connection closes with it.
            self?.clients[ObjectIdentifier(client)] = nil
        }
        return true
    }
}

// MARK: - The protocol

private struct ScreenRequest: Decodable, Sendable {
    /// The part that is read by itself, so that a refusal names its request.
    struct Identity: Decodable {
        var id: String?
    }

    /// What `guest-screen` says of the login session it runs in, on a line of its own before its client's first.
    struct Guest: Decodable {
        var naturalScrolling: Bool
    }

    struct Hello: Decodable {
        var `protocol`: Int
    }

    struct After: Decodable {
        var picture: Int
        var timeoutMilliseconds: Int
    }

    struct Region: Decodable {
        var x: Int?
        var y: Int?
        var width: Int?
        var height: Int?
    }

    struct Image: Decodable {
        var format: ScreenImage.Format
        var quality: Int?
        var maxWidth: Int?
        var maxHeight: Int?
        var region: Region?

        /// The part of a screen of `size` to show.
        func region(on size: KVMSize) throws -> CGRect {
            try VMKVM.region(x: region?.x, y: region?.y, width: region?.width, height: region?.height, of: size)
        }
    }

    /// Everything but the greeting. All parts are optional and done in this order.
    struct Work: Decodable {
        /// Waits until the screen shows another picture than this one.
        var after: After?
        /// The size of the screen the input is for.
        var screen: KVMSize?
        var input: [KVMInputEvent]?
        /// Waits until the picture has stayed the same.
        var settle: KVMSettle?
        var text: KVMTextRequest?
        var image: Image?

        var isEmpty: Bool { after == nil && screen == nil && input == nil && settle == nil && text == nil && image == nil }

        /// Refuses a part of the screen that isn't on a screen of `size`.
        func checkRegions(on size: KVMSize) throws {
            _ = try text?.region(on: size)
            _ = try image?.region(on: size)
        }
    }

    var guest: Guest?
    var hello: Hello?
    var kvm: Work?

    static func guest(in line: Data) -> Guest? {
        (try? JSONDecoder().decode(ScreenRequest.self, from: line))?.guest
    }

    /// Reads a request's line, and refuses one the window can't do.
    init(_ line: Data) throws {
        do {
            self = try JSONDecoder().decode(ScreenRequest.self, from: line)
        } catch let error as DecodingError {
            throw KVMRefusal(.badRequest, Self.reason(error))
        }
        try checkLimits()
    }

    private static func reason(_ error: DecodingError) -> String {
        func at(_ path: [any CodingKey]) -> String {
            path.map { key in key.intValue.map { "[\($0)]" } ?? ".\(key.stringValue)" }.joined().drop { $0 == "." }.description
        }
        switch error {
        case .keyNotFound(let key, let context): return "\(at(context.codingPath + [key])) is missing."
        case .typeMismatch(_, let context), .valueNotFound(_, let context), .dataCorrupted(let context):
            return context.codingPath.isEmpty ? "The request isn't an object of JSON." : "\(at(context.codingPath)): \(context.debugDescription)"
        @unknown default: return "The request can't be read."
        }
    }

    private func checkLimits() throws {
        guard let kvm else { return }
        func bound(_ value: Int, _ limits: ClosedRange<Int>, _ name: String) throws {
            guard limits.contains(value) else { throw KVMRefusal(.badRequest, "\(name) is from \(limits.lowerBound) to \(limits.upperBound).") }
        }
        if let after = kvm.after { try bound(after.timeoutMilliseconds, 0...60_000, "after.timeoutMilliseconds") }
        try kvm.settle?.check()
        if let image = kvm.image {
            if let quality = image.quality { try bound(quality, 1...100, "image.quality") }
            if let width = image.maxWidth { try bound(width, 1...100_000, "image.maxWidth") }
            if let height = image.maxHeight { try bound(height, 1...100_000, "image.maxHeight") }
        }
    }
}

private struct ScreenAnswer: Encodable, Sendable {
    struct Image: Encodable {
        var format: ScreenImage.Format
        var width: Int
        var height: Int
    }

    var id: String?
    var ok = true
    // To `hello`.
    var `protocol`: Int?
    var vm: String?
    var app: String?
    /// Whether the window can type the password of the VM's account.
    var password: Bool?
    // To `kvm`, and the screen's size also to `hello` and to a refusal for another size.
    var screen: KVMSize?
    /// The number of the picture the answer is about: it changes whenever the picture does.
    var picture: Int?
    var settled: Bool?
    var text: [KVMTextLine]?
    var image: Image?
    /// How many bytes of the image follow the answer's line.
    var bytes: Int?
    // To a request that isn't done.
    var code: String?
    var message: String?
}

// MARK: - A connection

/// A program in the VM that is connected: its requests are read and answered one after the other.
///
/// A client that only says that no more requests come still gets its answers. One that is gone has its request ended.
/// Either way, what it held is let go of.
private final class ScreenClient: @unchecked Sendable {
    struct Context: Sendable {
        let kvm: VMKVM
        let vmName: String
        let password: AccountPassword
    }

    private enum Incoming {
        case request(Data)
        case tooLong
        case ended
    }

    /// An answer, and the image whose bytes follow it.
    private typealias Reply = (answer: ScreenAnswer, image: Data?)

    private static let version = 1
    private static let maximumRequestBytes = 1_048_576
    /// How soon it is noticed that a client is gone while its request is being done.
    private static let watchInterval: Duration = .milliseconds(50)

    private let connection: VZVirtioSocketConnection
    private let descriptor: Int32
    private let context: Context
    @MainActor private let hand = KVMHand()
    /// Reads and writes, which take as long as the program on the other side likes.
    private let traffic = DispatchQueue(label: "dev.octomerge.macos-vm.screen-client", qos: .userInitiated)
    /// What was read of the requests to come. Only `traffic` uses it.
    private var pending = Data()

    @MainActor
    init(connection: VZVirtioSocketConnection, context: Context) {
        self.connection = connection
        self.context = context
        descriptor = fcntl(connection.fileDescriptor, F_DUPFD_CLOEXEC, 0)
    }

    deinit { close(descriptor) }

    /// Answers the client until it or the window ends the connection.
    @MainActor
    func serve() async {
        var greeted = false
        var open = descriptor >= 0
        while open {
            switch await nextRequest() {
            case .request(let line):
                if !greeted, let guest = ScreenRequest.guest(in: line) {
                    context.kvm.scrollsNaturally = guest.naturalScrolling
                    continue
                }
                guard let reply = await whileConnected({ [self, greeted] in await reply(to: line, greeted: greeted) }) else {
                    open = false
                    break
                }
                greeted = greeted || reply.answer.protocol != nil
                open = await write(reply)
            case .tooLong:
                _ = await write((refusal(KVMRefusal(.badRequest, "A request has at most \(Self.maximumRequestBytes) bytes."), id: nil), nil))
                open = false
            case .ended:
                open = false
            }
        }
        await context.kvm.release(hand)
        hangUp()
        connection.close()
    }

    /// Ends the connection, and the request that is being done.
    func hangUp() {
        _ = shutdown(descriptor, SHUT_RDWR)
    }

    // MARK: Requests

    @MainActor
    private func reply(to line: Data, greeted: Bool) async -> Reply {
        let id = (try? JSONDecoder().decode(ScreenRequest.Identity.self, from: line))?.id
        do {
            let request = try ScreenRequest(line)
            if let hello = request.hello { return (try await greeting(hello, id: id), nil) }
            guard let work = request.kvm else { throw KVMRefusal(.badRequest, "A request is hello or kvm.") }
            guard greeted else { throw KVMRefusal(.badRequest, "The first request is hello.") }
            return try await done(work, id: id)
        } catch {
            return (refusal(error, id: id), nil)
        }
    }

    @MainActor
    private func greeting(_ hello: ScreenRequest.Hello, id: String?) async throws -> ScreenAnswer {
        guard hello.protocol == Self.version else {
            throw KVMRefusal(.unsupportedProtocol, "The VM's window speaks version \(Self.version) of the protocol.")
        }
        if (try? context.kvm.screenSize()) == nil { try await context.kvm.wakeDisplay() }
        return ScreenAnswer(
            id: id,
            protocol: Self.version,
            vm: context.vmName,
            app: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
            password: context.password.exists,
            screen: try context.kvm.screenSize()
        )
    }

    private func refusal(_ error: Error, id: String?) -> ScreenAnswer {
        let refusal = error as? KVMRefusal
        return ScreenAnswer(
            id: id,
            ok: false,
            screen: refusal?.screen,
            code: refusal?.code.rawValue ?? "kvm_failed",
            message: error.localizedDescription
        )
    }

    /// Does the parts of a `kvm` request, in their order.
    @MainActor
    private func done(_ work: ScreenRequest.Work, id: String?) async throws -> Reply {
        let kvm = context.kvm
        // A client that only asks whether the window is there leaves a display asleep.
        if work.isEmpty { return (ScreenAnswer(id: id, screen: try kvm.screenSize(), picture: (try? kvm.pictures.current())?.number ?? kvm.pictures.lastNumber), nil) }
        try await kvm.wakeDisplay()
        if let after = work.after {
            try await kvm.pictures.change(from: after.picture, until: .now + .milliseconds(after.timeoutMilliseconds))
        }
        // A refusal means that no input was sent: what can be refused is, before the first event.
        try work.checkRegions(on: try kvm.checkSize(work.screen))
        guard let input = work.input, !input.isEmpty else { return try await seen(work, id: id) }
        try await kvm.send(input, by: hand, for: work.screen)
        do {
            return try await seen(work, id: id)
        } catch let refusal as KVMRefusal {
            throw VMError.runtime(refusal.message)
        }
    }

    /// Does the parts of a `kvm` request that only look at the screen.
    @MainActor
    private func seen(_ work: ScreenRequest.Work, id: String?) async throws -> Reply {
        let look = try await context.kvm.look(settle: work.settle, text: work.text)
        var answer = ScreenAnswer(id: id)
        answer.screen = look.picture.pixels.size
        answer.picture = look.picture.number
        answer.settled = look.settled
        async let image = encoded(look.picture, work.image)
        answer.text = try await look.lines()
        guard let image = try await image, let format = work.image?.format else { return (answer, nil) }
        answer.image = .init(format: format, width: image.width, height: image.height)
        answer.bytes = image.data.count
        return (answer, image.data)
    }

    private func encoded(_ picture: ScreenPicture, _ request: ScreenRequest.Image?) async throws -> ScreenImage? {
        guard let request else { return nil }
        let part = try request.region(on: picture.pixels.size)
        return try await VMKVM.encode {
            try ScreenImage(
                picture.pixels.part(part),
                format: request.format,
                quality: request.quality,
                maxWidth: request.maxWidth,
                maxHeight: request.maxHeight
            )
        }
    }

    // MARK: Traffic

    /// Does `work` for a client that is still there: when it goes meanwhile, `work` is cancelled and nil comes back.
    @MainActor
    private func whileConnected(_ work: @escaping @MainActor () async -> Reply) async -> Reply? {
        // The Mac doesn't fall asleep on a client, and the waits between its events are exact.
        let activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .latencyCritical], reason: "A program in the VM uses its screen")
        defer { ProcessInfo.processInfo.endActivity(activity) }
        let task = Task { @MainActor in await work() }
        let watch = Task.detached { [self] in
            while !isGone {
                guard (try? await Task.sleep(for: Self.watchInterval)) != nil else { return }
            }
            task.cancel()
        }
        defer { watch.cancel() }
        let reply = await task.value
        return isGone ? nil : reply
    }

    /// Whether the client, or the window's own end, has closed the connection. A client that only sends no more has not.
    private var isGone: Bool {
        var state = pollfd(fd: descriptor, events: Int16(POLLOUT), revents: 0)
        return poll(&state, 1, 0) > 0 && state.revents & Int16(POLLHUP | POLLERR | POLLNVAL) != 0
    }

    private func nextRequest() async -> Incoming {
        await withCheckedContinuation { continuation in
            traffic.async { [self] in continuation.resume(returning: readRequest()) }
        }
    }

    private func readRequest() -> Incoming {
        var buffer = [UInt8](repeating: 0, count: 65_536)
        var searched = 0
        while true {
            if let end = pending[searched...].firstIndex(of: 0x0A) {
                let line = Data(pending[..<end])
                pending = Data(pending[(end + 1)...])
                searched = 0
                if line.count > Self.maximumRequestBytes { return .tooLong }
                if line.isEmpty { continue }
                return .request(line)
            }
            searched = pending.count
            if searched > Self.maximumRequestBytes { return .tooLong }
            let count = RuntimeSocketIO.read(descriptor, &buffer, buffer.count)
            if count < 0, errno == EINTR { continue }
            guard count > 0 else { return .ended }
            pending.append(contentsOf: buffer[..<count])
        }
    }

    /// Sends an answer and what follows it; false when the client is gone.
    private func write(_ reply: Reply) async -> Bool {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .withoutEscapingSlashes
        guard let line = try? encoder.encode(reply.answer) else { return false }
        return await withCheckedContinuation { continuation in
            traffic.async { [self] in
                continuation.resume(returning: send(line + Data([0x0A])) && (reply.image.map(send) ?? true))
            }
        }
    }

    private func send(_ data: Data) -> Bool {
        data.withUnsafeBytes { bytes in
            guard let base = bytes.baseAddress else { return true }
            var offset = 0
            while offset < bytes.count {
                let written = Darwin.write(descriptor, base + offset, bytes.count - offset)
                if written < 0, errno == EINTR { continue }
                guard written > 0 else { return false }
                offset += written
            }
            return true
        }
    }
}
