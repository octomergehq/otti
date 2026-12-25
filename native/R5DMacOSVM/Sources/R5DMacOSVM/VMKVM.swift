import AppKit
import Foundation
import IOSurface
import ObjectiveC
@preconcurrency import Virtualization

/// A size in pixels.
struct KVMSize: Codable, Sendable, Equatable {
    var width: Int
    var height: Int
}

/// A screenshot the KVM wrote: where, and its size.
struct KVMImage: Codable, Sendable, Equatable {
    var path: String
    var width: Int
    var height: Int
}

/// A key that types a character, and the modifiers held with it.
struct KVMStroke: Codable, Sendable, Equatable {
    /// A macOS virtual key code.
    var code: UInt16
    var shift: Bool?
    var option: Bool?
}

/// One input event, in the screen's pixels.
struct KVMInputEvent: Codable, Sendable, Equatable {
    /// `pointer`, `key`, `scroll`, `wait` or `password`.
    var type: String
    /// pointer: where, from the top left of the screen.
    var x: Double?
    var y: Double?
    /// pointer: the buttons held: 1 left, 2 right, 4 middle.
    var buttons: Int?
    /// key: a macOS virtual key code, going down or up.
    var code: UInt16?
    var down: Bool?
    /// scroll: how far; positive x shows what is to the right, positive y what is below.
    var pixelsX: Double?
    var pixelsY: Double?
    /// scroll: the same in lines of a mouse wheel, 10 points each. Pixels win.
    var deltaX: Double?
    var deltaY: Double?
    /// wait: milliseconds.
    var milliseconds: Int?
    /// password, which types the password of the VM's account: the key of each character on the guest's keyboard layout,
    /// a U.S. keyboard's keys by default.
    var characters: [String: KVMStroke]?
}

struct KVMScreenshotRequest: Codable, Sendable, Equatable {
    /// An absolute path for the PNG; an existing file there is replaced.
    var path: String
    /// The screen scaled down to fit this box, if it is larger.
    var maxWidth: Int?
    var maxHeight: Int?
}

/// The part of the screen to read text in, in the screen's pixels from the top left: all of it by default.
struct KVMTextRequest: Codable, Sendable, Equatable {
    var x: Int?
    var y: Int?
    var width: Int?
    var height: Int?
    /// The languages of the text, such as `sv-SE`: English by default; with an empty list Vision tells the language.
    var languages: [String]?
    /// Whether each line comes with its words, too.
    var words: Bool?

    /// The part of a screen of `size` to read.
    func region(on size: KVMSize) throws -> CGRect {
        try VMKVM.region(x: x, y: y, width: width, height: height, of: size)
    }
}

/// A word of a line of text, and its box in the screen's pixels from the top left.
struct KVMTextWord: Codable, Sendable, Equatable {
    var text: String
    var x: Int
    var y: Int
    var width: Int
    var height: Int
}

/// A line of text the KVM read on the screen, and its box in the screen's pixels from the top left.
struct KVMTextLine: Codable, Sendable, Equatable {
    var text: String
    var x: Int
    var y: Int
    var width: Int
    var height: Int
    /// From 0 to 1.
    var confidence: Double
    var words: [KVMTextWord]?
}

/// How long the screen has to have shown the same before it counts as at rest, and how long to wait for that.
struct KVMSettle: Codable, Sendable, Equatable {
    var quietMilliseconds: Int
    var timeoutMilliseconds: Int

    func check() throws {
        guard (0...30_000).contains(quietMilliseconds), (0...30_000).contains(timeoutMilliseconds) else {
            throw KVMRefusal(.badRequest, "settle takes at most 30000 milliseconds.")
        }
    }
}

/// What a `kvm` control request asks: input events to send in order, then, once the screen has come to rest if `settle`
/// asks for that, a screenshot and the text on the screen, both of one picture.
struct KVMRequest: Codable, Sendable, Equatable {
    var input: [KVMInputEvent]?
    var settle: KVMSettle?
    var screenshot: KVMScreenshotRequest?
    var text: KVMTextRequest?
}

/// Why the KVM refuses a request, of which it has done nothing then.
struct KVMRefusal: LocalizedError {
    enum Code: String, Sendable {
        case badRequest = "bad_request"
        case unsupportedProtocol = "unsupported_protocol"
        case screenChanged = "screen_changed"
        case noPassword = "no_password"
        case keychainLocked = "keychain_locked"
    }

    let code: Code
    let message: String
    /// The screen's size now, when it isn't the one the input is for.
    var screen: KVMSize?

    init(_ code: Code, _ message: String, screen: KVMSize? = nil) {
        self.code = code
        self.message = message
        self.screen = screen
    }

    var errorDescription: String? { message }
}

/// What a client sees when it looks at the screen.
struct KVMLook: Sendable {
    let picture: ScreenPicture
    /// Whether the screen came to rest, when that was waited for.
    let settled: Bool?
    /// The text on the picture, when it was asked for.
    fileprivate let text: Task<[KVMTextLine], Error>?

    func lines() async throws -> [KVMTextLine]? {
        guard let text else { return nil }
        return try await withTaskCancellationHandler { try await text.value } onCancel: { text.cancel() }
    }
}

/// What a client of the KVM holds down, which is let go of when the client is gone.
@MainActor
final class KVMHand {
    fileprivate var keys: [UInt16] = []
    fileprivate var buttons = 0
    /// Where its pointer was last, as the VM's pointing device takes it.
    fileprivate var location = CGPoint.zero
    /// What is left of its scrolls: the guest moves by whole points.
    fileprivate var scrollRest = CGPoint.zero
}

/// The VM's KVM: its screen, keyboard and pointer, for the CLI's `kvm` commands and the agents that use them.
///
/// It works from the first boot screen on, with nothing installed in the guest and no permission on the Mac. The screen
/// is the guest display's framebuffer, which the VM's window shows; input goes to the VM's own virtual keyboard and
/// pointing device, as the window sends a person's typing and clicks. Virtualization has no public API for either, so
/// this uses the framework's own input events and framebuffer view, looked up at runtime: on a macOS without them the
/// VM runs as before, without a KVM.
///
/// Several clients may use it at once. Their input goes in one request's after another's, so what two of them type never
/// mixes; the screen is there for all of them at any time.
@MainActor
final class VMKVM {
    private static let pointerEventClass = "_VZScreenCoordinatePointerEvent"
    private static let pointerInitializer = NSSelectorFromString("initWithLocation:pressedButtons:")
    private static let keyEventClass = "_VZKeyEvent"
    private static let keyInitializer = NSSelectorFromString("initWithType:keyCode:")
    private static let scrollEventClass = "_VZScrollWheelEvent"
    private static let scrollInitializer = NSSelectorFromString(
        "initWithScrollingDeltaX:scrollingDeltaY:acceleratedScrollingDeltaX:acceleratedScrollingDeltaY:scrollPhase:momentumPhase:"
    )
    private static let sendPointerEvents = NSSelectorFromString("sendPointerEvents:")
    private static let sendKeyEvents = NSSelectorFromString("sendKeyEvents:")
    private static let sendScrollWheelEvents = NSSelectorFromString("sendScrollWheelEvents:")
    private static let keyboards = NSSelectorFromString("_keyboards")
    private static let pointingDevices = NSSelectorFromString("_pointingDevices")
    private static let framebufferViewClass = "_VZFramebufferView"
    /// How far macOS moves for a line of a mouse wheel.
    private static let pointsPerLine = 10.0
    private static let longestScroll = (pixels: 30_000.0, lines: 1_000.0)
    /// The longest wait one event may ask for, and all of a request together: others wait for their turn meanwhile.
    private static let maximumWaitMilliseconds = 10_000
    private static let maximumWaitsMilliseconds = 120_000
    private static let shiftKey: UInt16 = 0x38
    private static let optionKey: UInt16 = 0x3A

    /// Whether this macOS has the framework classes and methods the KVM uses.
    static var isAvailable: Bool {
        func responds(_ className: String, _ selector: Selector) -> Bool {
            (NSClassFromString(className) as? NSObject.Type)?.instancesRespond(to: selector) ?? false
        }
        return responds(pointerEventClass, pointerInitializer)
            && responds(keyEventClass, keyInitializer)
            && responds(scrollEventClass, scrollInitializer)
            && VZVirtualMachine.instancesRespond(to: keyboards)
            && VZVirtualMachine.instancesRespond(to: pointingDevices)
            && NSClassFromString(framebufferViewClass) != nil
    }

    private let virtualMachine: VZVirtualMachine
    private weak var view: NSView?
    /// The VM's keyboard and pointing device the KVM sends to: their places in the VM's configuration.
    private let keyboardIndex: Int
    private let pointerIndex: Int
    /// The password of the VM's account, for the input event that types it.
    private let password: () async throws -> String
    private var lastSize: KVMSize?
    /// Whether macOS in the VM scrolls as fingers move ("natural"), its default. It turns the VM's scroll events around then.
    /// Only programs in the VM can tell (GuestScreen).
    var scrollsNaturally = true
    /// The input of the request whose turn it is, and of those that wait for theirs.
    private var lastInput: Task<Void, Never>?
    /// The pictures the screen shows.
    private(set) lazy var pictures = ScreenPictures { [weak self] in
        guard let self else { throw VMError.runtime("The VM's window has closed.") }
        let surface = try framebuffer()
        return (surface, isHiDPI(width: IOSurfaceGetWidth(surface)))
    }

    init(
        virtualMachine: VZVirtualMachine,
        view: NSView,
        keyboardIndex: Int,
        pointerIndex: Int,
        password: @escaping () async throws -> String
    ) {
        self.virtualMachine = virtualMachine
        self.view = view
        self.keyboardIndex = keyboardIndex
        self.pointerIndex = pointerIndex
        self.password = password
    }

    // MARK: - Screen

    /// The guest display's framebuffer: the surface the VM's window draws now.
    private func framebuffer() throws -> IOSurfaceRef {
        guard virtualMachine.state == .running || virtualMachine.state == .paused else {
            throw VMError.runtime("The VM isn't running, so it has no screen to show.")
        }
        func find(_ view: NSView) -> NSView? {
            if NSStringFromClass(type(of: view)) == Self.framebufferViewClass { return view }
            for subview in view.subviews {
                if let found = find(subview) { return found }
            }
            return nil
        }
        guard let view, let framebufferView = find(view), let contents = framebufferView.layer?.contents,
              CFGetTypeID(contents as CFTypeRef) == IOSurfaceGetTypeID() else {
            throw VMError.runtime("The VM's screen shows no picture: its display hasn't started yet, or it sleeps and didn't wake up.")
        }
        return unsafeBitCast(contents as AnyObject, to: IOSurfaceRef.self)
    }

    /// Whether a display `width` pixels wide has two of them for a point: the guest's has the pixels that the view has on
    /// this Mac's screen.
    private func isHiDPI(width: Int) -> Bool { Double(width) > (view?.bounds.width ?? 0) * 1.5 }

    /// The screen's size in pixels. A display that sleeps keeps the size it had.
    func screenSize() throws -> KVMSize {
        do {
            let surface = try framebuffer()
            let size = KVMSize(width: IOSurfaceGetWidth(surface), height: IOSurfaceGetHeight(surface))
            lastSize = size
            return size
        } catch {
            guard virtualMachine.state == .running, let lastSize else { throw error }
            return lastSize
        }
    }

    /// Has the guest's display show something: one that sleeps is woken by a key, as on any Mac, and one that hasn't
    /// started yet gets a few seconds.
    func wakeDisplay() async throws {
        func sleeps() -> Bool { virtualMachine.state == .running && (try? framebuffer()) == nil }
        guard sleeps() else { return }
        try await inTurn { [self] in
            guard sleeps() else { return }
            let keyboard = try inputDevices().keyboard
            for event in [try makeKeyEvent(code: Self.shiftKey, down: true), try makeKeyEvent(code: Self.shiftKey, down: false)] {
                keyboard.perform(Self.sendKeyEvents, with: [event] as NSArray)
                // The key comes up again also when the client goes meanwhile.
                try? await Task.sleep(for: .milliseconds(30))
            }
        }
        let deadline = ContinuousClock.now + .seconds(5)
        while sleeps(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(50)) }
        // Its first pictures are dark: it fades in.
        try await Task.sleep(for: .milliseconds(600))
    }

    /// What the screen shows, once it has come to rest if `settle` asks for that, with the text on it if `text` does.
    func look(settle: KVMSettle? = nil, text: KVMTextRequest? = nil) async throws -> KVMLook {
        func reading(_ picture: ScreenPicture) -> Task<[KVMTextLine], Error>? {
            text.map { text in Task { try await Self.text(on: picture, text) } }
        }
        try await wakeDisplay()
        var settled: Bool?
        var early: KVMLook?
        if let settle {
            try settle.check()
            let quiet: Duration = .milliseconds(settle.quietMilliseconds)
            var tries = 0
            settled = try await pictures.rest(
                for: quiet,
                until: .now + .milliseconds(settle.timeoutMilliseconds),
                early: min(quiet / 2, .milliseconds(100))
            ) { picture in
                // The screen has mostly come to rest by now: its text is read while that is waited for.
                guard text != nil, tries < 2 else { return }
                tries += 1
                early = KVMLook(picture: picture, settled: nil, text: reading(picture))
            }
        }
        let picture = try pictures.current()
        if let early, early.picture.scene == picture.scene {
            return KVMLook(picture: early.picture, settled: settled, text: early.text)
        }
        return KVMLook(picture: picture, settled: settled, text: reading(picture))
    }

    /// The part of a screen of `size` that `x`, `y`, `width` and `height` name: all of it by default.
    nonisolated static func region(x: Int?, y: Int?, width: Int?, height: Int?, of size: KVMSize) throws -> CGRect {
        let region = CGRect(x: x ?? 0, y: y ?? 0, width: width ?? size.width, height: height ?? size.height)
            .intersection(CGRect(x: 0, y: 0, width: size.width, height: size.height))
        guard !region.isEmpty else { throw KVMRefusal(.badRequest, "The region is outside the VM's screen (\(size.width)×\(size.height)).") }
        return region
    }

    /// Writes `picture` as a PNG to `request.path`, scaled down to fit its box, and returns the image's size.
    func write(_ picture: ScreenPicture, to request: KVMScreenshotRequest) async throws -> KVMImage {
        let destination = URL(fileURLWithPath: request.path)
        guard request.path.hasPrefix("/"), destination.lastPathComponent != "" else {
            throw KVMRefusal(.badRequest, "A screenshot needs an absolute file path.")
        }
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: destination.deletingLastPathComponent().path, isDirectory: &isDirectory),
              isDirectory.boolValue else {
            throw KVMRefusal(.badRequest, "The folder for \(request.path) doesn't exist.")
        }
        let image = try await Self.encode { try ScreenImage(picture.pixels, maxWidth: request.maxWidth, maxHeight: request.maxHeight) }
        // Written beside the destination and renamed over it, readable by this user only.
        let temporary = destination.deletingLastPathComponent()
            .appendingPathComponent(".\(destination.lastPathComponent).\(UUID().uuidString).tmp")
        guard FileManager.default.createFile(atPath: temporary.path, contents: image.data, attributes: [.posixPermissions: 0o600]) else {
            throw VMError.runtime("Could not write the screenshot to \(request.path).")
        }
        guard rename(temporary.path, destination.path) == 0 else {
            let reason = String(cString: strerror(errno))
            try? FileManager.default.removeItem(at: temporary)
            throw VMError.runtime("Could not write the screenshot to \(request.path): \(reason).")
        }
        return KVMImage(path: destination.path, width: image.width, height: image.height)
    }

    /// Encodes an image beside the window's own work: a large one takes a tenth of a second.
    nonisolated static func encode(_ image: @escaping @Sendable () throws -> ScreenImage) async throws -> ScreenImage {
        try await Task.detached(priority: .userInitiated) { try image() }.value
    }

    /// The most lines `text` returns, which keeps an answer within the control socket's size.
    nonisolated static let maximumTextLines = 300

    /// The text on `picture`, or in a part of it, read on this Mac (TextReader), line by line from the top.
    nonisolated static func text(on picture: ScreenPicture, _ request: KVMTextRequest) async throws -> [KVMTextLine] {
        let region = try request.region(on: picture.pixels.size)
        let left = Int(region.minX), top = Int(region.minY)
        let lines = try await TextReader.read(
            picture.pixels.part(region),
            languages: request.languages,
            words: request.words == true,
            enlarged: !picture.isHiDPI
        ).map { line in
            var line = line
            line.x += left
            line.y += top
            line.words = line.words?.map { word in
                var word = word
                word.x += left
                word.y += top
                return word
            }
            return line
        }
        return Array(lines.sorted { ($0.y, $0.x) < ($1.y, $1.x) }.prefix(maximumTextLines))
    }

    // MARK: - Input

    /// Sends `events` in order, once it is their turn, for the client whose hand is `hand`. They are all checked before
    /// the first is sent: a KVMRefusal means that none was. `screen` is the size of the screen they are for, if it
    /// matters. When one fails, or the task is cancelled, what they had pressed is let go of.
    func send(_ events: [KVMInputEvent], by hand: KVMHand, for screen: KVMSize? = nil) async throws {
        try await wakeDisplay()
        try await inTurn { [self] in
            let events = try await typingPassword(in: events)
            let size = try checkSize(screen)
            for event in events { try validate(event, screen: size) }
            guard events.reduce(0, { $0 + ($1.type == "wait" ? $1.milliseconds! : 0) }) <= Self.maximumWaitsMilliseconds else {
                throw KVMRefusal(.badRequest, "The input of one request waits at most \(Self.maximumWaitsMilliseconds / 1_000) seconds in all.")
            }
            let held = (keys: hand.keys, buttons: hand.buttons)
            do {
                let devices = try inputDevices()
                for event in events {
                    try Task.checkCancellation()
                    if event.type == "wait" {
                        try await Task.sleep(for: .milliseconds(event.milliseconds!))
                    } else {
                        try send(event, to: devices, by: hand, on: size)
                    }
                }
            } catch {
                release(hand, downTo: held.keys, buttons: held.buttons)
                throw error
            }
        }
    }

    /// Lets go of all that `hand` holds, once it is its turn.
    func release(_ hand: KVMHand) async {
        try? await inTurn { [self] in release(hand, downTo: [], buttons: 0) }
    }

    /// The screen's size; refuses when it isn't `expected`.
    @discardableResult
    func checkSize(_ expected: KVMSize?) throws -> KVMSize {
        let size = try screenSize()
        if let expected, expected != size {
            throw KVMRefusal(.screenChanged, "The VM's screen is \(size.width)×\(size.height) now.", screen: size)
        }
        return size
    }

    /// Does `work` once what was asked for before it is done.
    private func inTurn(_ work: @escaping @MainActor () async throws -> Void) async throws {
        let previous = lastInput
        let current = Task { @MainActor in
            await previous?.value
            try Task.checkCancellation()
            try await work()
        }
        lastInput = Task { _ = await current.result }
        try await withTaskCancellationHandler { try await current.value } onCancel: { current.cancel() }
    }

    private struct InputDevices {
        let keyboard: NSObject
        let pointer: NSObject
    }

    private func inputDevices() throws -> InputDevices {
        guard virtualMachine.state == .running else {
            throw VMError.runtime("The VM isn't running, so it takes no input.")
        }
        return InputDevices(
            keyboard: try device(Self.keyboards, index: keyboardIndex, sends: Self.sendKeyEvents, what: "keyboard"),
            pointer: try device(Self.pointingDevices, index: pointerIndex, sends: Self.sendPointerEvents, what: "pointing device")
        )
    }

    /// Sends one event that isn't a wait, and notes in `hand` what it holds.
    private func send(_ event: KVMInputEvent, to devices: InputDevices, by hand: KVMHand, on screen: KVMSize) throws {
        switch event.type {
        case "pointer":
            // The device takes a point on the screen from 0 to 1 on each axis, from the top left: the middle of the
            // pixel asked for.
            let location = CGPoint(
                x: (event.x! + 0.5) / Double(screen.width),
                y: (event.y! + 0.5) / Double(screen.height)
            )
            let pointerEvent = try makePointerEvent(location: location, buttons: event.buttons ?? 0)
            hand.location = location
            hand.buttons = event.buttons ?? 0
            devices.pointer.perform(Self.sendPointerEvents, with: [pointerEvent] as NSArray)
        case "key":
            let code = event.code!, down = event.down!
            let keyEvent = try makeKeyEvent(code: code, down: down)
            hand.keys.removeAll { $0 == code }
            if down { hand.keys.append(code) }
            devices.keyboard.perform(Self.sendKeyEvents, with: [keyEvent] as NSArray)
        default:
            // In the guest's points, of which it moves by whole ones: what is left goes with this client's next scroll.
            let isInPixels = event.pixelsX != nil || event.pixelsY != nil
            let unit = isInPixels ? (isHiDPI(width: screen.width) ? 0.5 : 1) : Self.pointsPerLine
            let x = hand.scrollRest.x + ((isInPixels ? event.pixelsX : event.deltaX) ?? 0) * unit
            let y = hand.scrollRest.y + ((isInPixels ? event.pixelsY : event.deltaY) ?? 0) * unit
            func whole(_ distance: Double) -> Double { (distance + (distance < 0 ? -1e-6 : 1e-6)).rounded(.towardZero) }
            hand.scrollRest = CGPoint(x: x - whole(x), y: y - whole(y))
            guard whole(x) != 0 || whole(y) != 0 else { return }
            let scrollEvent = try makeScrollEvent(x: whole(x), y: whole(y))
            devices.pointer.perform(Self.sendScrollWheelEvents, with: [scrollEvent] as NSArray)
        }
    }

    /// Lets go of the keys and buttons `hand` holds beyond `keys` and `buttons`, the last pressed first.
    private func release(_ hand: KVMHand, downTo keys: [UInt16], buttons: Int) {
        // A VM that has stopped holds nothing.
        guard let devices = try? inputDevices() else {
            hand.keys = []
            hand.buttons = 0
            return
        }
        for code in hand.keys.reversed() where !keys.contains(code) {
            if let event = try? makeKeyEvent(code: code, down: false) {
                devices.keyboard.perform(Self.sendKeyEvents, with: [event] as NSArray)
            }
        }
        hand.keys = keys
        if hand.buttons != buttons, let event = try? makePointerEvent(location: hand.location, buttons: buttons) {
            devices.pointer.perform(Self.sendPointerEvents, with: [event] as NSArray)
        }
        hand.buttons = buttons
    }

    /// `events` with the keys that type the account's password in the place of a `password` event.
    private func typingPassword(in events: [KVMInputEvent]) async throws -> [KVMInputEvent] {
        guard events.contains(where: { $0.type == "password" }) else { return events }
        let password = try await password()
        return try events.flatMap { event in
            guard event.type == "password" else { return [event] }
            return try password.flatMap { character -> [KVMInputEvent] in
                guard let stroke = event.characters.map({ $0[String(character)] }) ?? USKeyboard.stroke(of: character) else {
                    throw KVMRefusal(.badRequest, "The guest's keyboard layout has no key for a character of the password.")
                }
                return Self.typing(stroke)
            }
        }
    }

    /// The events that type one character, in a rhythm that macOS follows at any load: 22 milliseconds.
    private static func typing(_ stroke: KVMStroke) -> [KVMInputEvent] {
        func key(_ code: UInt16, _ down: Bool) -> KVMInputEvent { KVMInputEvent(type: "key", code: code, down: down) }
        let held = (stroke.option == true ? [optionKey] : []) + (stroke.shift == true ? [shiftKey] : [])
        return held.map { key($0, true) }
            + [key(stroke.code, true), KVMInputEvent(type: "wait", milliseconds: 10), key(stroke.code, false)]
            + held.reversed().map { key($0, false) }
            + [KVMInputEvent(type: "wait", milliseconds: 12)]
    }

    private func validate(_ event: KVMInputEvent, screen: KVMSize) throws {
        switch event.type {
        case "pointer":
            guard let x = event.x, let y = event.y, x.isFinite, y.isFinite,
                  x >= 0, y >= 0, x < Double(screen.width), y < Double(screen.height) else {
                throw KVMRefusal(.badRequest, "A pointer event needs x and y on the screen (\(screen.width)×\(screen.height)).")
            }
            guard (0...7).contains(event.buttons ?? 0) else { throw KVMRefusal(.badRequest, "Pointer buttons are 1 (left), 2 (right) and 4 (middle).") }
        case "key":
            guard let code = event.code, code < 0x80, event.down != nil else {
                throw KVMRefusal(.badRequest, "A key event needs a macOS virtual key code and whether it goes down.")
            }
        case "scroll":
            let limits = Self.longestScroll
            guard abs(event.pixelsX ?? 0) <= limits.pixels, abs(event.pixelsY ?? 0) <= limits.pixels,
                  abs(event.deltaX ?? 0) <= limits.lines, abs(event.deltaY ?? 0) <= limits.lines else {
                throw KVMRefusal(.badRequest, "A scroll event moves at most \(Int(limits.pixels)) pixels, or \(Int(limits.lines)) lines.")
            }
        case "wait":
            guard let milliseconds = event.milliseconds, (0...Self.maximumWaitMilliseconds).contains(milliseconds) else {
                throw KVMRefusal(.badRequest, "A wait lasts 0 to \(Self.maximumWaitMilliseconds) milliseconds.")
            }
        default:
            throw KVMRefusal(.badRequest, "Unknown input event \(event.type).")
        }
    }

    /// The VM's input device at `index` of the list `list` returns, which must handle `sends`.
    private func device(_ list: Selector, index: Int, sends: Selector, what: String) throws -> NSObject {
        guard let devices = virtualMachine.perform(list)?.takeUnretainedValue() as? [NSObject],
              devices.indices.contains(index), devices[index].responds(to: sends) else {
            throw VMError.runtime("The VM's \(what) doesn't take input from the KVM.")
        }
        return devices[index]
    }

    /// `alloc` of `className`, then the initializer `initialize` calls; Swift keeps a strong reference to the allocated
    /// object until the initializer has returned, whatever it does with it.
    private func make(_ className: String, _ initializer: Selector, _ initialize: (AnyObject, IMP) -> Unmanaged<AnyObject>?) throws -> AnyObject {
        guard let eventClass = NSClassFromString(className),
              let implementation = class_getMethodImplementation(eventClass, initializer) else {
            throw VMError.unsupportedHost("This macOS has no \(className), so the KVM can't send input.")
        }
        let allocated: AnyObject = (eventClass as AnyObject).perform(NSSelectorFromString("alloc")).takeUnretainedValue()
        guard let object = initialize(allocated, implementation)?.takeRetainedValue() else {
            throw VMError.runtime("Could not create a \(className).")
        }
        return object
    }

    private func makePointerEvent(location: CGPoint, buttons: Int) throws -> AnyObject {
        typealias Initializer = @convention(c) (AnyObject, Selector, CGPoint, Int) -> Unmanaged<AnyObject>?
        return try make(Self.pointerEventClass, Self.pointerInitializer) { allocated, implementation in
            unsafeBitCast(implementation, to: Initializer.self)(allocated, Self.pointerInitializer, location, buttons)
        }
    }

    private func makeKeyEvent(code: UInt16, down: Bool) throws -> AnyObject {
        typealias Initializer = @convention(c) (AnyObject, Selector, Int, UInt16) -> Unmanaged<AnyObject>?
        return try make(Self.keyEventClass, Self.keyInitializer) { allocated, implementation in
            // The event's type: 0 a key going down, 1 going up.
            unsafeBitCast(implementation, to: Initializer.self)(allocated, Self.keyInitializer, down ? 0 : 1, code)
        }
    }

    /// A scroll by `x` and `y` points: a mouse wheel's event, which has no phases. macOS moves by exactly that distance then;
    /// the changes of a trackpad's gesture go through its acceleration, which makes 25 to 380 points of 100.
    private func makeScrollEvent(x: Double, y: Double) throws -> AnyObject {
        typealias Initializer = @convention(c) (AnyObject, Selector, Double, Double, Double, Double, UInt, UInt) -> Unmanaged<AnyObject>?
        let direction = scrollsNaturally ? 1.0 : -1.0
        return try make(Self.scrollEventClass, Self.scrollInitializer) { allocated, implementation in
            unsafeBitCast(implementation, to: Initializer.self)(
                allocated,
                Self.scrollInitializer,
                x * direction,
                y * direction,
                x * direction / Self.pointsPerLine,
                y * direction / Self.pointsPerLine,
                0,
                0
            )
        }
    }
}

/// The keys of a U.S. keyboard that type the characters of the passwords setup gives VMs: letters and digits.
enum USKeyboard {
    /// macOS's virtual key codes of a to z, then of 0 to 9.
    private static let codes: [UInt16] = [
        0x00, 0x0B, 0x08, 0x02, 0x0E, 0x03, 0x05, 0x04, 0x22, 0x26, 0x28, 0x25, 0x2E,
        0x2D, 0x1F, 0x23, 0x0C, 0x0F, 0x01, 0x11, 0x20, 0x09, 0x0D, 0x07, 0x10, 0x06,
        0x1D, 0x12, 0x13, 0x14, 0x15, 0x17, 0x16, 0x1A, 0x1C, 0x19,
    ]
    private static let characters = Array("abcdefghijklmnopqrstuvwxyz0123456789")

    static func stroke(of character: Character) -> KVMStroke? {
        guard character.isASCII, let index = characters.firstIndex(of: Character(character.lowercased())) else { return nil }
        return KVMStroke(code: codes[index], shift: character.isUppercase ? true : nil)
    }
}
