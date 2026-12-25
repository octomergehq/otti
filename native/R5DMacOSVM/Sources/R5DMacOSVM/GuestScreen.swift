import Darwin
import Foundation

/// The program with which others in a VM reach the VM's window, and use its screen, keyboard and pointer (ScreenSocket):
/// this app, of which the window puts a copy into the VM's shared folder.
///
///     /Volumes/My Shared Files/Octomerge Screen/OttiMacOSVM.app/Contents/MacOS/OttiMacOSVM guest-screen
///
/// It passes its standard input on to the window, and the window's answers to its standard output, until either side
/// ends. Two more uses don't reach the window: `--secure-input` says what the keyboard types into and which key types
/// each character (GuestKeyboard), and `--paste` puts a text on the clipboard for a moment (GuestClipboard).
enum GuestScreen {
    /// What this app is started with in the VM.
    static let command = "guest-screen"
    private static let folderName = "Octomerge Screen"
    private static let appName = "OttiMacOSVM.app"
    private static let temporaryPrefix = ".OttiMacOSVM."

    // MARK: On the Mac

    /// Puts a copy of this app into the VM's shared folder, which the VM sees read-only. One that is there already stays,
    /// unless it is another version's: a VM that resumes may be running it.
    static func offer(in sharedDirectory: URL) throws {
        let files = FileManager.default
        let app = Bundle.main.bundleURL
        guard app.pathExtension == "app" else { throw VMError.runtime("The window doesn't run from its app.") }
        let folder = sharedDirectory.appendingPathComponent(folderName, isDirectory: true)
        let copy = folder.appendingPathComponent(appName, isDirectory: true)
        for file in (try? files.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? [] where file.lastPathComponent.hasPrefix(temporaryPrefix) {
            try? files.removeItem(at: file)
        }
        if files.contentsEqual(atPath: app.path, andPath: copy.path) { return }
        try files.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o755])
        let temporary = folder.appendingPathComponent("\(temporaryPrefix)\(UUID().uuidString)", isDirectory: true)
        defer { try? files.removeItem(at: temporary) }
        try files.copyItem(at: app, to: temporary)
        // In one step, so that the VM never sees half a copy; an earlier one goes with the temporary folder.
        let replaces = files.fileExists(atPath: copy.path)
        guard renamex_np(temporary.path, copy.path, UInt32(replaces ? RENAME_SWAP : RENAME_EXCL)) == 0 else {
            throw VMError.runtime("Could not name \(copy.path): \(String(cString: strerror(errno))).")
        }
    }

    // MARK: In the VM

    /// Runs the program, and returns its exit status.
    static func main(_ arguments: [String]) -> Int32 {
        switch arguments {
        case []: passThrough()
        case ["--secure-input"]: GuestKeyboard.main()
        case ["--paste"]: GuestClipboard.main()
        default: fail("Usage: \(command) [--secure-input | --paste]", status: 2)
        }
    }

    /// Says why on standard error, in one line.
    static func fail(_ message: String, status: Int32 = 1) -> Int32 {
        try? FileHandle.standardError.write(contentsOf: Data("\(message)\n".utf8))
        return status
    }

    private static func passThrough() -> Int32 {
        let window = socket(AF_VSOCK, SOCK_STREAM, 0)
        guard window >= 0 else {
            return errno == ENODEV
                ? fail("This Mac isn't a VM with a window that offers its screen. A VM whose app was updated is one once it was shut down and started again.")
                : fail("This macOS has no sockets to a VM's window: \(String(cString: strerror(errno))).")
        }
        var address = sockaddr_vm()
        address.svm_len = UInt8(MemoryLayout<sockaddr_vm>.size)
        address.svm_family = sa_family_t(AF_VSOCK)
        address.svm_port = ScreenSocket.port
        address.svm_cid = UInt32(VMADDR_CID_HOST)
        let connected = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(window, $0, socklen_t(MemoryLayout<sockaddr_vm>.size)) }
        }
        guard connected == 0 else {
            return errno == EAGAIN
                ? fail("The VM's window takes no connection: too many programs are connected, or it can't use the VM's screen on this Mac.")
                : fail("Could not connect to the VM's window: \(String(cString: strerror(errno))).")
        }
        // What the window can't see from the outside: which way macOS scrolls here.
        let isNatural = UserDefaults.standard.object(forKey: "com.apple.swipescrolldirection") as? Bool ?? true
        let note = Data("{\"guest\":{\"naturalScrolling\":\(isNatural)}}\n".utf8)
        _ = note.withUnsafeBytes { write(window, $0.baseAddress!, note.count) }
        // Whoever started this may be done asking, and still wait for answers.
        Thread.detachNewThread {
            _ = copy(from: STDIN_FILENO, to: window)
            _ = shutdown(window, SHUT_WR)
        }
        let error = copy(from: window, to: STDOUT_FILENO)
        return error == 0 ? EXIT_SUCCESS : fail("The connection to the VM's window broke: \(String(cString: strerror(error))).")
    }

    /// Copies all that comes from `source` until it ends; returns the error that ended it, or 0. A destination that is
    /// closed ends it as well: nobody wants the rest.
    private static func copy(from source: Int32, to destination: Int32) -> Int32 {
        var buffer = [UInt8](repeating: 0, count: 262_144)
        while true {
            let count = RuntimeSocketIO.read(source, &buffer, buffer.count)
            if count < 0, errno == EINTR { continue }
            guard count > 0 else { return count == 0 ? 0 : errno }
            var offset = 0
            while offset < count {
                let written = buffer.withUnsafeBytes { write(destination, $0.baseAddress! + offset, count - offset) }
                if written < 0, errno == EINTR { continue }
                guard written > 0 else { return errno == EPIPE ? 0 : errno }
                offset += written
            }
        }
    }
}
