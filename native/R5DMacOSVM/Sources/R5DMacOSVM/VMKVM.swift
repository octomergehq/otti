import AppKit
import Foundation
import ImageIO
import IOSurface
import ObjectiveC
import UniformTypeIdentifiers
@preconcurrency import Virtualization
import Vision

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

/// One input event, in the screen's pixels.
struct KVMInputEvent: Codable, Sendable, Equatable {
    /// `pointer`, `key`, `scroll` or `wait`.
    var type: String
    /// pointer: where, from the top left of the screen.
    var x: Double?
    var y: Double?
    /// pointer: the buttons held: 1 left, 2 right, 4 middle.
    var buttons: Int?
    /// key: a macOS virtual key code, going down or up.
    var code: UInt16?
    var down: Bool?
    /// scroll: how far, in lines; positive x shows what is to the right, positive y what is below.
    var deltaX: Double?
    var deltaY: Double?
    /// wait: milliseconds.
    var milliseconds: Int?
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
}

/// What a `kvm` control request asks: input events to send in order, then a screenshot and the text on the screen.
struct KVMRequest: Codable, Sendable, Equatable {
    var input: [KVMInputEvent]?
    var screenshot: KVMScreenshotRequest?
    var text: KVMTextRequest?
}

/// The VM's KVM: its screen, keyboard and pointer, for the CLI's `kvm` commands and the agents that use them.
///
/// It works from the first boot screen on, with nothing installed in the guest and no permission on the Mac. The screen
/// is the guest display's framebuffer, which the VM's window shows; input goes to the VM's own virtual keyboard and
/// pointing device, as the window sends a person's typing and clicks. Virtualization has no public API for either, so
/// this uses the framework's own input events and framebuffer view, looked up at runtime: on a macOS without them the
/// VM runs as before, without a KVM.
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
    /// How much a scroll line moves when the guest accelerates scrolling.
    private static let pixelsPerLine = 10.0
    /// The longest wait one event may ask for.
    private static let maximumWaitMilliseconds = 10_000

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

    init(virtualMachine: VZVirtualMachine, view: NSView, keyboardIndex: Int, pointerIndex: Int) {
        self.virtualMachine = virtualMachine
        self.view = view
        self.keyboardIndex = keyboardIndex
        self.pointerIndex = pointerIndex
    }

    // MARK: - Screen

    /// The guest display's framebuffer: the surface the VM's window draws.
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
            throw VMError.runtime("The VM's screen isn't available yet: its display hasn't started.")
        }
        return unsafeBitCast(contents as AnyObject, to: IOSurfaceRef.self)
    }

    /// The screen's size in pixels.
    func screenSize() throws -> KVMSize {
        let surface = try framebuffer()
        return KVMSize(width: IOSurfaceGetWidth(surface), height: IOSurfaceGetHeight(surface))
    }

    /// A copy of the screen as it is now.
    private func screenImage() throws -> CGImage {
        let surface = try framebuffer()
        let format = IOSurfaceGetPixelFormat(surface)
        // 'BGRA': 8 bits per channel, blue first in memory.
        guard format == 0x4247_5241 else {
            throw VMError.runtime(String(format: "The VM's screen has a pixel format the KVM can't read (0x%08x).", format))
        }
        IOSurfaceLock(surface, .readOnly, nil)
        defer { IOSurfaceUnlock(surface, .readOnly, nil) }
        let width = IOSurfaceGetWidth(surface)
        let height = IOSurfaceGetHeight(surface)
        let sourceBytesPerRow = IOSurfaceGetBytesPerRow(surface)
        let bytesPerRow = width * 4
        guard width > 0, height > 0, sourceBytesPerRow >= bytesPerRow else {
            throw VMError.runtime("The VM's screen is empty.")
        }
        let source = IOSurfaceGetBaseAddress(surface)
        var pixels = Data(count: bytesPerRow * height)
        pixels.withUnsafeMutableBytes { destination in
            guard let target = destination.baseAddress else { return }
            for row in 0..<height {
                memcpy(target + row * bytesPerRow, source + row * sourceBytesPerRow, bytesPerRow)
            }
        }
        guard let provider = CGDataProvider(data: pixels as CFData),
              let image = CGImage(
                width: width,
                height: height,
                bitsPerComponent: 8,
                bitsPerPixel: 32,
                bytesPerRow: bytesPerRow,
                space: CGColorSpace(name: CGColorSpace.sRGB)!,
                bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue),
                provider: provider,
                decode: nil,
                shouldInterpolate: false,
                intent: .defaultIntent
              ) else {
            throw VMError.runtime("Could not copy the VM's screen.")
        }
        return image
    }

    /// Writes the screen as a PNG to `request.path`, scaled down to fit its box, and returns the screen's size and the
    /// image's.
    func screenshot(_ request: KVMScreenshotRequest) throws -> (screen: KVMSize, image: KVMImage) {
        let destination = URL(fileURLWithPath: request.path)
        guard request.path.hasPrefix("/"), destination.lastPathComponent != "" else {
            throw VMError.usage("A screenshot needs an absolute file path.")
        }
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: destination.deletingLastPathComponent().path, isDirectory: &isDirectory),
              isDirectory.boolValue else {
            throw VMError.usage("The folder for \(request.path) doesn't exist.")
        }
        let image = try screenImage()
        let screen = KVMSize(width: image.width, height: image.height)
        let fit = min(
            1,
            request.maxWidth.map { Double($0) / Double(image.width) } ?? 1,
            request.maxHeight.map { Double($0) / Double(image.height) } ?? 1
        )
        let width = max(1, Int((Double(image.width) * fit).rounded()))
        let height = max(1, Int((Double(image.height) * fit).rounded()))
        var output = image
        if width != image.width || height != image.height {
            guard let context = CGContext(
                data: nil,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: 0,
                space: CGColorSpace(name: CGColorSpace.sRGB)!,
                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
            ) else {
                throw VMError.runtime("Could not scale the VM's screen.")
            }
            context.interpolationQuality = .high
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            guard let scaled = context.makeImage() else { throw VMError.runtime("Could not scale the VM's screen.") }
            output = scaled
        }
        let png = NSMutableData()
        guard let writer = CGImageDestinationCreateWithData(png, UTType.png.identifier as CFString, 1, nil) else {
            throw VMError.runtime("Could not encode the screenshot.")
        }
        CGImageDestinationAddImage(writer, output, nil)
        guard CGImageDestinationFinalize(writer) else { throw VMError.runtime("Could not encode the screenshot.") }
        // Written beside the destination and renamed over it, readable by this user only.
        let temporary = destination.deletingLastPathComponent()
            .appendingPathComponent(".\(destination.lastPathComponent).\(UUID().uuidString).tmp")
        guard FileManager.default.createFile(atPath: temporary.path, contents: png as Data, attributes: [.posixPermissions: 0o600]) else {
            throw VMError.runtime("Could not write the screenshot to \(request.path).")
        }
        guard rename(temporary.path, destination.path) == 0 else {
            let reason = String(cString: strerror(errno))
            try? FileManager.default.removeItem(at: temporary)
            throw VMError.runtime("Could not write the screenshot to \(request.path): \(reason).")
        }
        return (screen, KVMImage(path: destination.path, width: width, height: height))
    }

    /// The most lines `readText` returns, which keeps an answer within the control socket's size.
    static let maximumTextLines = 300

    /// The text on the screen, or in a part of it, read on this Mac with Vision's text recognition (in English),
    /// line by line from the top.
    func readText(_ request: KVMTextRequest) throws -> [KVMTextLine] {
        let image = try screenImage()
        let screen = CGRect(x: 0, y: 0, width: image.width, height: image.height)
        let region = CGRect(
            x: request.x ?? 0,
            y: request.y ?? 0,
            width: request.width ?? image.width,
            height: request.height ?? image.height
        ).intersection(screen).integral
        guard !region.isEmpty, let part = image.cropping(to: region) else {
            throw VMError.usage("The text region is outside the VM's screen.")
        }
        let recognition = VNRecognizeTextRequest()
        recognition.recognitionLevel = .accurate
        recognition.recognitionLanguages = ["en-US"]
        recognition.usesLanguageCorrection = true
        do {
            try VNImageRequestHandler(cgImage: part, options: [:]).perform([recognition])
        } catch {
            throw VMError.runtime("Could not read the text on the VM's screen: \(error.localizedDescription)")
        }
        let lines = (recognition.results ?? []).compactMap { observation -> KVMTextLine? in
            guard let candidate = observation.topCandidates(1).first, !candidate.string.isEmpty else { return nil }
            // Vision's box is a fraction of the image, from its bottom left.
            let box = observation.boundingBox
            return KVMTextLine(
                text: String(candidate.string.prefix(300)),
                x: Int((region.minX + box.minX * region.width).rounded()),
                y: Int((region.minY + (1 - box.maxY) * region.height).rounded()),
                width: Int((box.width * region.width).rounded()),
                height: Int((box.height * region.height).rounded()),
                confidence: (Double(candidate.confidence) * 100).rounded() / 100
            )
        }
        return Array(lines.sorted { ($0.y, $0.x) < ($1.y, $1.x) }.prefix(Self.maximumTextLines))
    }

    // MARK: - Input

    /// Sends `events` in order. They are all checked before the first is sent.
    func perform(_ events: [KVMInputEvent]) async throws {
        let screen = try screenSize()
        for event in events { try validate(event, screen: screen) }
        guard virtualMachine.state == .running else {
            throw VMError.runtime("The VM isn't running, so it takes no input.")
        }
        let keyboard = try device(Self.keyboards, index: keyboardIndex, sends: Self.sendKeyEvents, what: "keyboard")
        let pointer = try device(Self.pointingDevices, index: pointerIndex, sends: Self.sendPointerEvents, what: "pointing device")
        for event in events {
            switch event.type {
            case "pointer":
                // The device takes a point on the screen from 0 to 1 on each axis, from the top left: the middle of the
                // pixel asked for.
                let location = CGPoint(
                    x: (event.x! + 0.5) / Double(screen.width),
                    y: (event.y! + 0.5) / Double(screen.height)
                )
                let pointerEvent = try makePointerEvent(location: location, buttons: event.buttons ?? 0)
                pointer.perform(Self.sendPointerEvents, with: [pointerEvent] as NSArray)
            case "key":
                let keyEvent = try makeKeyEvent(code: event.code!, down: event.down!)
                keyboard.perform(Self.sendKeyEvents, with: [keyEvent] as NSArray)
            case "scroll":
                let deltaX = event.deltaX ?? 0
                let deltaY = event.deltaY ?? 0
                let scrollEvent = try makeScrollEvent(deltaX: deltaX, deltaY: deltaY)
                pointer.perform(Self.sendScrollWheelEvents, with: [scrollEvent] as NSArray)
            default:
                try await Task.sleep(nanoseconds: UInt64(event.milliseconds!) * 1_000_000)
            }
        }
    }

    private func validate(_ event: KVMInputEvent, screen: KVMSize) throws {
        switch event.type {
        case "pointer":
            guard let x = event.x, let y = event.y, x.isFinite, y.isFinite,
                  x >= 0, y >= 0, x < Double(screen.width), y < Double(screen.height) else {
                throw VMError.usage("A pointer event needs x and y on the screen (\(screen.width)×\(screen.height)).")
            }
            guard (0...7).contains(event.buttons ?? 0) else { throw VMError.usage("Pointer buttons are 1 (left), 2 (right) and 4 (middle).") }
        case "key":
            guard let code = event.code, code < 0x80, event.down != nil else {
                throw VMError.usage("A key event needs a macOS virtual key code and whether it goes down.")
            }
        case "scroll":
            guard (event.deltaX ?? 0).isFinite, (event.deltaY ?? 0).isFinite,
                  abs(event.deltaX ?? 0) <= 1_000, abs(event.deltaY ?? 0) <= 1_000 else {
                throw VMError.usage("A scroll event moves at most 1000 lines.")
            }
        case "wait":
            guard let milliseconds = event.milliseconds, (0...Self.maximumWaitMilliseconds).contains(milliseconds) else {
                throw VMError.usage("A wait lasts 0 to \(Self.maximumWaitMilliseconds) milliseconds.")
            }
        default:
            throw VMError.usage("Unknown input event \(event.type).")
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

    private func makeScrollEvent(deltaX: Double, deltaY: Double) throws -> AnyObject {
        typealias Initializer = @convention(c) (AnyObject, Selector, Double, Double, Double, Double, UInt, UInt) -> Unmanaged<AnyObject>?
        return try make(Self.scrollEventClass, Self.scrollInitializer) { allocated, implementation in
            // No scroll or momentum phase: a mouse wheel's lines, not a trackpad's gesture.
            unsafeBitCast(implementation, to: Initializer.self)(
                allocated,
                Self.scrollInitializer,
                deltaX,
                deltaY,
                deltaX * Self.pixelsPerLine,
                deltaY * Self.pixelsPerLine,
                0,
                0
            )
        }
    }
}
