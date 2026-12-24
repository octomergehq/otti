import CoreGraphics
import Darwin
import Foundation
import Vision

/// Pixels of a VM's screen: four bytes each (blue, green, red, unused), row by row from the top left.
struct ScreenPixels: Sendable {
    let width: Int
    let height: Int
    let data: Data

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
}

/// Reads the text on a VM's screen with Vision, on this Mac, in a process of its own: this app's executable, started
/// with `read-text`, which reads one image and ends.
///
/// macOS compiles Vision's models for this Mac into the app's cache folder and opens them there again for every image. A
/// process whose cache folder changes meanwhile (someone empties it, or another build of the app replaces what it holds)
/// can't read text any more until it ends, and a VM's window may run for weeks. A new process opens the models that are
/// there, or compiles them, so reading works for as long as the window runs. It costs about 0.15 s for an image. While
/// macOS compiles the models (half a minute or more, the first time on each macOS version), the VM's window goes on, and
/// so it does when reading fails, whatever way.
enum TextReader {
    /// What this app is started with to read one image.
    static let command = "read-text"
    /// How long one image may take: compiling the models takes 40 seconds on a fast Mac.
    private static let timeLimit: TimeInterval = 240
    /// A process that failed sooner is worth another: the models may have been changing just then.
    private static let retryLimit: TimeInterval = 40

    /// What the process reads on standard input: this as one line of JSON, then the image's pixels.
    private struct Header: Codable {
        var width: Int
        var height: Int
        var languages: [String]?
    }

    /// What it writes on standard output: the lines, or why it couldn't read them.
    private struct Answer: Codable {
        var lines: [KVMTextLine]?
        var error: String?
    }

    /// The lines of text on `pixels`, each with its box in them. `languages`: English by default; an empty list lets
    /// Vision tell the language.
    static func read(_ pixels: ScreenPixels, languages: [String]?) async throws -> [KVMTextLine] {
        let start = Date()
        do {
            return try await readInProcess(pixels, languages: languages)
        } catch {
            guard Date().timeIntervalSince(start) < retryLimit else { throw error }
            return try await readInProcess(pixels, languages: languages)
        }
    }

    private static func readInProcess(_ pixels: ScreenPixels, languages: [String]?) async throws -> [KVMTextLine] {
        try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                continuation.resume(with: Result { try runProcess(pixels, languages: languages) })
            }
        }
    }

    private static func runProcess(_ pixels: ScreenPixels, languages: [String]?) throws -> [KVMTextLine] {
        // The app's folder can go while a VM's window runs from it, with the cache it is in: then this process reads.
        guard let executable = Bundle.main.executableURL, FileManager.default.isExecutableFile(atPath: executable.path) else {
            return try recognize(pixels, languages: languages)
        }
        let process = Process()
        process.executableURL = executable
        process.arguments = [command]
        process.qualityOfService = .userInitiated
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
        try? input.fileHandleForWriting.write(contentsOf: JSONEncoder().encode(Header(width: pixels.width, height: pixels.height, languages: languages)) + Data([0x0A]))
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
                languages: header.languages
            )
        } catch {
            answer.error = error.localizedDescription
        }
        guard let data = try? JSONEncoder().encode(answer), (try? FileHandle.standardOutput.write(contentsOf: data)) != nil else { return EXIT_FAILURE }
        return answer.lines == nil ? EXIT_FAILURE : EXIT_SUCCESS
    }

    private static func recognize(_ pixels: ScreenPixels, languages: [String]?) throws -> [KVMTextLine] {
        guard let image = pixels.image() else { throw VMError.runtime("The image of the VM's screen is incomplete.") }
        let recognition = VNRecognizeTextRequest()
        recognition.recognitionLevel = .accurate
        recognition.usesLanguageCorrection = true
        if let languages, languages.isEmpty {
            recognition.automaticallyDetectsLanguage = true
        } else {
            recognition.recognitionLanguages = languages ?? ["en-US"]
        }
        try VNImageRequestHandler(cgImage: image, options: [:]).perform([recognition])
        let width = Double(pixels.width), height = Double(pixels.height)
        return (recognition.results ?? []).compactMap { observation in
            guard let candidate = observation.topCandidates(1).first, !candidate.string.isEmpty else { return nil }
            // Vision's box is a fraction of the image, from its bottom left.
            let box = observation.boundingBox
            return KVMTextLine(
                text: String(candidate.string.prefix(300)),
                x: Int((box.minX * width).rounded()),
                y: Int(((1 - box.maxY) * height).rounded()),
                width: Int((box.width * width).rounded()),
                height: Int((box.height * height).rounded()),
                confidence: (Double(candidate.confidence) * 100).rounded() / 100
            )
        }
    }
}
