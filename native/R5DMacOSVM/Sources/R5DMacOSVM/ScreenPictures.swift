import CoreGraphics
import Foundation
import ImageIO
import IOSurface
import UniformTypeIdentifiers

/// Pixels of a VM's screen: four bytes each (blue, green, red, unused), row by row from the top left.
struct ScreenPixels: Sendable {
    let width: Int
    let height: Int
    let data: Data

    init(width: Int, height: Int, data: Data) {
        self.width = width
        self.height = height
        self.data = data
    }

    /// A copy of what `surface`, the display's, holds now.
    init(_ surface: IOSurfaceRef) throws {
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
        self.init(width: width, height: height, data: pixels)
    }

    var size: KVMSize { KVMSize(width: width, height: height) }

    func image() -> CGImage? {
        guard width > 0, height > 0, data.count == width * height * 4, let provider = CGDataProvider(data: data as CFData) else { return nil }
        return CGImage(
            width: width,
            height: height,
            bitsPerComponent: 8,
            bitsPerPixel: 32,
            bytesPerRow: width * 4,
            space: CGColorSpace(name: CGColorSpace.sRGB)!,
            bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue),
            provider: provider,
            decode: nil,
            shouldInterpolate: false,
            intent: .defaultIntent
        )
    }

    /// The image at another size.
    func image(width: Int, height: Int) -> CGImage? {
        guard width != self.width || height != self.height else { return image() }
        guard let image = image(), let context = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: CGColorSpace(name: CGColorSpace.sRGB)!,
            bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
        ) else { return nil }
        context.interpolationQuality = .high
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        return context.makeImage()
    }

    /// The part inside `region`, which lies within the pixels and has whole coordinates.
    func part(_ region: CGRect) -> ScreenPixels {
        let x = Int(region.minX), y = Int(region.minY), width = Int(region.width), height = Int(region.height)
        guard width != self.width || height != self.height else { return self }
        var part = Data(capacity: width * height * 4)
        for row in y..<(y + height) {
            let start = data.startIndex + (row * self.width + x) * 4
            part.append(data[start..<(start + width * 4)])
        }
        return ScreenPixels(width: width, height: height, data: part)
    }

    /// A checksum, which two pictures of a screen have in common only if they are the same.
    var checksum: UInt64 {
        data.withUnsafeBytes { bytes -> UInt64 in
            // Eight pixels at a time, side by side: a fraction of a millisecond for a screen of 1200×736.
            let end = bytes.count & ~31
            var sums = SIMD8<UInt32>(1, 2, 3, 4, 5, 6, 7, 8) &* 0x9E37_79B1
            for offset in stride(from: 0, to: end, by: 32) {
                sums = (sums ^ bytes.loadUnaligned(fromByteOffset: offset, as: SIMD8<UInt32>.self)) &* 0x9E37_79B1
                sums ^= sums &>> 15
            }
            var sum = UInt64(width) << 32 | UInt64(height)
            for part in sums.indices.map({ sums[$0] }) + bytes[end...].map(UInt32.init) {
                sum = (sum ^ UInt64(part)) &* 0x9E37_79B1_85EB_CA87
                sum ^= sum >> 29
            }
            return sum
        }
    }
}

/// A picture the VM's screen showed, with its number.
struct ScreenPicture: Sendable {
    let number: Int
    /// The number of the picture with which the screen last came to show something new. Pictures that only take turns, such
    /// as those of a blinking text cursor, are of one scene.
    let scene: Int
    let pixels: ScreenPixels
    /// Whether the guest draws two pixels for a point (HiDPI): its text is twice as large in pixels then.
    let isHiDPI: Bool
}

/// The pictures the VM's screen shows, each with a number: for clients that wait for the next one, or for the screen to
/// come to rest.
///
/// The display draws into two or three surfaces in turn, so a new picture always comes with another surface or another
/// seed of the same one, which cost nothing to ask for. Only then are the pixels copied and compared, half a millisecond
/// for a screen of 1200×736. So any number of clients may wait for pictures, many times a second, and nobody looks while
/// none waits.
@MainActor
final class ScreenPictures {
    private struct Seen: Equatable {
        var surface: IOSurfaceID
        var seed: UInt32
    }

    /// How often the screen is looked at while someone waits.
    private static let interval: Duration = .milliseconds(15)

    /// How many pictures may take turns on a screen at rest. A text cursor fades through four or five; what spins or plays
    /// has more.
    private static let turns = 6

    private let display: () throws -> (surface: IOSurfaceRef, isHiDPI: Bool)
    private var seen: Seen?
    private var picture: ScreenPicture?
    /// The checksums of the pictures shown lately, the last one at the end.
    private var lately: [UInt64] = []
    /// How many pictures in a row were among those shown lately.
    private var returned = 0
    /// When the scene last changed.
    private var changed: ContinuousClock.Instant?

    /// The number of the last picture that was looked at; 0 before the first.
    var lastNumber: Int { picture?.number ?? 0 }

    /// `display` gives the surface the display shows now, and whether it is a HiDPI one.
    init(display: @escaping () throws -> (surface: IOSurfaceRef, isHiDPI: Bool)) {
        self.display = display
    }

    /// The picture the screen shows now. It has the number of the one before unless a pixel differs.
    func current() throws -> ScreenPicture {
        let (surface, isHiDPI) = try display()
        let seen = Seen(surface: IOSurfaceGetID(surface), seed: IOSurfaceGetSeed(surface))
        if let picture, seen == self.seen { return picture }
        let pixels = try ScreenPixels(surface)
        let checksum = pixels.checksum
        self.seen = seen
        if let picture, checksum == lately.last { return picture }
        let returns = lately.contains(checksum)
        lately = lately.filter { $0 != checksum }.suffix(Self.turns - 1) + [checksum]
        returned = returns ? returned + 1 : 0
        let number = (picture?.number ?? 0) + 1
        // One picture that comes back is something that was undone, such as a pressed button. When the next one does, too,
        // they take turns.
        let goesOn = returned > 1
        if !goesOn { changed = .now }
        let picture = ScreenPicture(number: number, scene: goesOn ? picture?.scene ?? number : number, pixels: pixels, isHiDPI: isHiDPI)
        self.picture = picture
        return picture
    }

    /// Waits until the screen shows another picture than number `number`, or until `deadline`.
    func change(from number: Int, until deadline: ContinuousClock.Instant) async throws {
        while true {
            // A screen without a picture, such as one that gets another size, has one again in a moment.
            if let picture = try? current(), picture.number != number { return }
            let now = ContinuousClock.now
            if now >= deadline { return }
            try await Task.sleep(until: min(deadline, now + Self.interval), clock: .continuous)
        }
    }

    /// Waits until the screen has shown the same scene for `quiet`; returns false when it hasn't at `deadline`. `atRest` is
    /// called each time the scene has stayed the same for `early`.
    func rest(
        for quiet: Duration,
        until deadline: ContinuousClock.Instant,
        early: Duration? = nil,
        atRest: (ScreenPicture) -> Void = { _ in }
    ) async throws -> Bool {
        let begin = ContinuousClock.now
        var told: ContinuousClock.Instant?
        while true {
            let picture = try? current()
            let now = ContinuousClock.now
            if picture == nil { changed = now }
            let since = max(begin, changed ?? begin)
            if now - since >= quiet { return true }
            if now >= deadline { return false }
            if let picture, let early, told != since, now - since >= early {
                told = since
                atRest(picture)
            }
            try await Task.sleep(until: min(deadline, since + quiet, now + Self.interval), clock: .continuous)
        }
    }
}

/// An encoded picture of the VM's screen, or of a part of it.
struct ScreenImage: Sendable {
    enum Format: String, Codable, Sendable {
        case png, jpeg
    }

    let data: Data
    let width: Int
    let height: Int

    /// Encodes `pixels`, scaled down to fit `maxWidth` and `maxHeight` when they are larger. `quality`, from 1 to 100, is
    /// a JPEG's.
    init(_ pixels: ScreenPixels, format: Format = .png, quality: Int? = nil, maxWidth: Int? = nil, maxHeight: Int? = nil) throws {
        let fit = min(
            1,
            maxWidth.map { Double($0) / Double(pixels.width) } ?? 1,
            maxHeight.map { Double($0) / Double(pixels.height) } ?? 1
        )
        width = max(1, Int((Double(pixels.width) * fit).rounded()))
        height = max(1, Int((Double(pixels.height) * fit).rounded()))
        guard let image = pixels.image(width: width, height: height) else { throw VMError.runtime("Could not copy the VM's screen.") }
        let encoded = NSMutableData()
        let type = format == .png ? UTType.png : UTType.jpeg
        guard let writer = CGImageDestinationCreateWithData(encoded, type.identifier as CFString, 1, nil) else {
            throw VMError.runtime("Could not encode the screenshot.")
        }
        let options = format == .jpeg ? [kCGImageDestinationLossyCompressionQuality: Double(quality ?? 80) / 100] : [:]
        CGImageDestinationAddImage(writer, image, options as CFDictionary)
        guard CGImageDestinationFinalize(writer) else { throw VMError.runtime("Could not encode the screenshot.") }
        data = encoded as Data
    }
}
