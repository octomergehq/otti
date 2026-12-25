import CoreGraphics
import CoreText
import Darwin
import Foundation
import Vision

/// Reads the text on a VM's screen with Vision, on this Mac, in a process of its own: this app's executable, started
/// with `read-text`, which reads one image and ends.
///
/// macOS compiles Vision's models for this Mac into the app's cache folder and opens them there again for every image. A
/// process whose cache folder changes meanwhile (someone empties it, or another build of the app replaces what it holds)
/// can't read text any more until it ends, and a VM's window may run for weeks. A new process opens the models that are
/// there, or compiles them, so reading works for as long as the window runs. It costs about 0.15 s for an image. While
/// macOS compiles the models (half a minute or more, the first time on each macOS version), the VM's window goes on, and
/// so it does when reading fails, whatever way. `warmUp` has macOS compile them before anyone asks for a text.
enum TextReader {
    /// What this app is started with to read one image.
    static let command = "read-text"
    /// How long one image may take: compiling the models takes 40 seconds on a fast Mac.
    private static let timeLimit: TimeInterval = 240
    /// A process that failed sooner is worth another: the models may have been changing just then.
    private static let retryLimit: TimeInterval = 40
    /// How many images are read at once, for all clients; the others wait.
    private static let places = Places(3)

    /// What the process reads on standard input: this as one line of JSON, then the image's pixels.
    private struct Header: Codable {
        var width: Int
        var height: Int
        var languages: [String]?
        var words: Bool?
        var enlarged: Bool?
    }

    /// What it writes on standard output: the lines, or why it couldn't read them.
    private struct Answer: Codable {
        var lines: [KVMTextLine]?
        var error: String?
    }

    /// The lines of text on `pixels`, each with its box in them, and with `words` its words' boxes too.
    ///
    /// `languages` are the text's, such as `sv-SE`, of which Vision uses those it knows: English by default. With an empty
    /// list Vision tells the language. With `enlarged` it gets the picture at twice its size, which takes 10 milliseconds
    /// more: on a screen that isn't HiDPI it misses small labels otherwise, such as the OK on a dialog's button.
    ///
    /// When the task is cancelled, only the waiting ends: the process may be compiling the models, which the next read needs.
    static func read(
        _ pixels: ScreenPixels,
        languages: [String]? = nil,
        words: Bool = false,
        enlarged: Bool = false
    ) async throws -> [KVMTextLine] {
        let (results, result) = AsyncThrowingStream<[KVMTextLine], Error>.makeStream()
        let header = Header(width: pixels.width, height: pixels.height, languages: languages, words: words, enlarged: enlarged)
        Task.detached(priority: .userInitiated) {
            await places.take()
            do {
                result.yield(try await readTwice(pixels, header: header, quality: .userInitiated))
                result.finish()
            } catch {
                result.finish(throwing: error)
            }
            await places.leave()
        }
        for try await lines in results { return lines }
        throw CancellationError()
    }

    /// Reads small images, so that macOS compiles the models if it has to: a client that asks for the text on a VM's screen
    /// then doesn't wait for that. Takes half a second once they are compiled.
    ///
    /// The first image needs what is used for most scripts. Arabic and Devanagari have models of their own, which take
    /// another 20 seconds each, and Vision also looks for them where it only takes something for such a script when it is to
    /// tell the language.
    static func warmUp() async {
        await warmUp(["Continue"], languages: nil)
        await warmUp(["متابعة", "जारी रखें"], languages: [])
    }

    private static func warmUp(_ words: [String], languages: [String]?) async {
        let width = 160, height = 48 * words.count
        guard let context = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: CGColorSpace(name: CGColorSpace.sRGB)!,
            bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
        ) else { return }
        context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        let font = CTFontCreateWithName("Helvetica" as CFString, 24, nil)
        for (index, word) in words.enumerated() {
            context.textPosition = CGPoint(x: 20, y: 16 + 48 * index)
            CTLineDraw(CTLineCreateWithAttributedString(NSAttributedString(string: word, attributes: [.init(kCTFontAttributeName as String): font])), context)
        }
        guard let data = context.data else { return }
        let pixels = ScreenPixels(width: width, height: height, data: Data(bytes: data, count: width * height * 4))
        _ = try? await readTwice(pixels, header: Header(width: width, height: height, languages: languages), quality: .utility)
    }

    private static func readTwice(_ pixels: ScreenPixels, header: Header, quality: QualityOfService) async throws -> [KVMTextLine] {
        let start = Date()
        do {
            return try await readInProcess(pixels, header: header, quality: quality)
        } catch {
            guard Date().timeIntervalSince(start) < retryLimit else { throw error }
            return try await readInProcess(pixels, header: header, quality: quality)
        }
    }

    private static func readInProcess(_ pixels: ScreenPixels, header: Header, quality: QualityOfService) async throws -> [KVMTextLine] {
        try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                continuation.resume(with: Result { try runProcess(pixels, header: header, quality: quality) })
            }
        }
    }

    private static func runProcess(_ pixels: ScreenPixels, header: Header, quality: QualityOfService) throws -> [KVMTextLine] {
        // The app's folder can go while a VM's window runs from it, with the cache it is in: then this process reads.
        guard let executable = Bundle.main.executableURL, FileManager.default.isExecutableFile(atPath: executable.path) else {
            return try recognize(pixels, header: header)
        }
        let process = Process()
        process.executableURL = executable
        process.arguments = [command]
        process.qualityOfService = quality
        let input = Pipe()
        let output = Pipe()
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        try process.run()
        let pid = process.processIdentifier
        let limit = DispatchWorkItem { kill(pid, SIGKILL) }
        DispatchQueue.global().asyncAfter(deadline: .now() + timeLimit, execute: limit)
        defer { limit.cancel() }
        // It reads all of its input before it writes anything. One that ended early says why in its status.
        try? input.fileHandleForWriting.write(contentsOf: JSONEncoder().encode(header) + Data([0x0A]))
        try? input.fileHandleForWriting.write(contentsOf: pixels.data)
        try? input.fileHandleForWriting.close()
        let written = (try? output.fileHandleForReading.readToEnd()) ?? Data()
        process.waitUntilExit()
        let answer = try? JSONDecoder().decode(Answer.self, from: written)
        if let lines = answer?.lines { return lines }
        let reason = answer?.error ?? (process.terminationReason == .uncaughtSignal
            ? "macOS's text recognition ended with signal \(process.terminationStatus)"
            : "macOS's text recognition ended with status \(process.terminationStatus)")
        throw VMError.runtime("Could not read the text on the VM's screen: \(reason)")
    }

    /// What the process does: reads the image on standard input and writes its text. Returns its exit status.
    static func main() -> Int32 {
        var answer = Answer()
        do {
            let input = try FileHandle.standardInput.readToEnd() ?? Data()
            guard let end = input.firstIndex(of: 0x0A) else { throw VMError.usage("\(command) reads an image of a VM's screen from the app.") }
            let header = try JSONDecoder().decode(Header.self, from: input[..<end])
            answer.lines = try recognize(
                ScreenPixels(width: header.width, height: header.height, data: Data(input[(end + 1)...])),
                header: header
            )
        } catch {
            answer.error = error.localizedDescription
        }
        guard let data = try? JSONEncoder().encode(answer), (try? FileHandle.standardOutput.write(contentsOf: data)) != nil else { return EXIT_FAILURE }
        return answer.lines == nil ? EXIT_FAILURE : EXIT_SUCCESS
    }

    private static func recognize(_ pixels: ScreenPixels, header: Header) throws -> [KVMTextLine] {
        let scale = header.enlarged == true ? 2 : 1
        guard let image = pixels.image(width: pixels.width * scale, height: pixels.height * scale) else {
            throw VMError.runtime("The image of the VM's screen is incomplete.")
        }
        let recognition = VNRecognizeTextRequest()
        recognition.recognitionLevel = .accurate
        recognition.usesLanguageCorrection = true
        if let languages = header.languages, languages.isEmpty {
            recognition.automaticallyDetectsLanguage = true
        } else {
            let known = known(header.languages ?? [], of: (try? recognition.supportedRecognitionLanguages()) ?? [])
            recognition.recognitionLanguages = known.isEmpty ? ["en-US"] : known
        }
        try VNImageRequestHandler(cgImage: image, options: [:]).perform([recognition])
        return (recognition.results ?? []).compactMap { observation in
            guard let candidate = observation.topCandidates(1).first, !candidate.string.isEmpty else { return nil }
            var box = KVMTextBox(observation.boundingBox, in: pixels.size)
            let words = header.words == true ? words(of: candidate, on: pixels) : nil
            if words != nil { box = box.tightened(on: pixels) }
            return KVMTextLine(
                text: String(candidate.string.prefix(300)),
                x: box.x,
                y: box.y,
                width: box.width,
                height: box.height,
                confidence: (Double(candidate.confidence) * 100).rounded() / 100,
                words: words
            )
        }
    }

    /// The languages among `all`, Vision's, that are the ones in `wanted`, in their order; Vision refuses an image for one
    /// it doesn't know. A guest names its languages with the region of its settings, such as `ja-SE` and `zh-Hans-CN`, so
    /// the same language in the same script counts: `ja-JP` and `zh-Hans`.
    private static func known(_ wanted: [String], of all: [String]) -> [String] {
        func language(_ tag: String) -> String? {
            let full = Locale.Language(identifier: Locale.Language(identifier: tag).maximalIdentifier)
            guard let code = full.languageCode?.identifier, let script = full.script?.identifier else { return nil }
            return "\(code)-\(script)"
        }
        var found: [String] = []
        for tag in wanted {
            let same = language(tag)
            guard let match = all.contains(tag) ? tag : all.first(where: { same != nil && language($0) == same }), !found.contains(match) else { continue }
            found.append(match)
        }
        return found
    }

    /// The words of a line, what stands between spaces, each with its box.
    private static func words(of line: VNRecognizedText, on pixels: ScreenPixels) -> [KVMTextWord] {
        line.string.prefix(300).split(whereSeparator: \.isWhitespace).compactMap { word in
            guard let box = try? line.boundingBox(for: word.startIndex..<word.endIndex) else { return nil }
            let place = KVMTextBox(box.boundingBox, in: pixels.size).tightened(on: pixels)
            return KVMTextWord(text: String(word), x: place.x, y: place.y, width: place.width, height: place.height)
        }
    }
}

/// A box in the pixels of an image, from its top left.
private struct KVMTextBox {
    /// How much a color channel may differ between two blank columns side by side: text differs more from what is behind it.
    private static let sameness = 24

    private(set) var x: Int
    let y: Int
    private(set) var width: Int
    let height: Int

    /// Vision's box is a fraction of the image, from its bottom left.
    init(_ box: CGRect, in size: KVMSize) {
        let width = Double(size.width), height = Double(size.height)
        x = Int((box.minX * width).rounded())
        y = Int(((1 - box.maxY) * height).rounded())
        self.width = Int((box.width * width).rounded())
        self.height = Int((box.height * height).rounded())
    }

    /// The box without the blank columns at its sides. Vision has a word reach to where the next one starts, however wide
    /// the space between them is. Where every column differs from the next, as over a photo, the box stays as it is.
    func tightened(on pixels: ScreenPixels) -> KVMTextBox {
        let rows = max(y, 0)..<max(min(y + height, pixels.height), 0, y)
        var left = max(x, 0), right = min(x + width, pixels.width) - 1
        guard left < right else { return self }
        pixels.data.withUnsafeBytes { bytes in
            func isBlank(_ column: Int, beside other: Int) -> Bool {
                rows.allSatisfy { row in
                    let one = (row * pixels.width + column) * 4, two = (row * pixels.width + other) * 4
                    return (0..<3).allSatisfy { abs(Int(bytes[one + $0]) - Int(bytes[two + $0])) <= Self.sameness }
                }
            }
            while left < right, isBlank(left, beside: left + 1) { left += 1 }
            while left < right, isBlank(right, beside: right - 1) { right -= 1 }
        }
        guard left < right else { return self }
        var box = self
        box.x = left
        box.width = right - left + 1
        return box
    }
}

/// Room for a number of things at once: the others wait, and come in the order they asked.
private actor Places {
    private var free: Int
    private var waiting: [CheckedContinuation<Void, Never>] = []

    init(_ count: Int) { free = count }

    func take() async {
        guard free == 0 else {
            free -= 1
            return
        }
        await withCheckedContinuation { waiting.append($0) }
    }

    func leave() {
        if waiting.isEmpty { free += 1 } else { waiting.removeFirst().resume() }
    }
}
