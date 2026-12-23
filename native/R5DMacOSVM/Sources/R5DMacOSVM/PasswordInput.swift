import Darwin
import Foundation

/// A password a command reads from standard input: one line from a pipe, or typed without echo at a terminal. It never
/// comes as an argument, which other processes on the Mac could read.
enum PasswordInput {
    static func read(prompt: String) throws -> String {
        let value: String
        if isatty(STDIN_FILENO) == 1 {
            var buffer = [CChar](repeating: 0, count: 512)
            guard let typed = readpassphrase(prompt, &buffer, buffer.count, RPP_REQUIRE_TTY) else {
                throw VMError.usage("Could not read the password.")
            }
            value = String(cString: typed)
            buffer.withUnsafeMutableBufferPointer { _ = memset_s($0.baseAddress, $0.count, 0, $0.count) }
        } else {
            guard let line = readLine(strippingNewline: true) else {
                throw VMError.usage("Give the password on standard input, one line.")
            }
            value = line
        }
        guard !value.isEmpty, value.utf8.count <= 255, !value.contains("\0"), !value.contains("\r") else {
            throw VMError.usage("The password must be 1 to 255 bytes on one line.")
        }
        return value
    }
}
