import Darwin
import Foundation

final class VMExclusiveLock: @unchecked Sendable {
    private var descriptor: Int32
    let url: URL

    init(url: URL, vmName: String) throws {
        self.url = url
        descriptor = open(url.path, O_CREAT | O_RDWR | O_CLOEXEC, S_IRUSR | S_IWUSR)
        guard descriptor >= 0 else {
            throw VMError.runtime("Could not open VM lock at \(url.path): \(String(cString: strerror(errno))).")
        }
        guard flock(descriptor, LOCK_EX | LOCK_NB) == 0 else {
            let lockError = errno
            close(descriptor)
            descriptor = -1
            if lockError == EWOULDBLOCK {
                throw VMError.vmBusy("VM \(vmName) is already being created, run, or changed by another process.")
            }
            throw VMError.runtime("Could not lock VM \(vmName): \(String(cString: strerror(lockError))).")
        }
        let owner = "pid=\(getpid())\n"
        _ = ftruncate(descriptor, 0)
        _ = owner.withCString { write(descriptor, $0, strlen($0)) }
        _ = fsync(descriptor)
    }

    func release() {
        guard descriptor >= 0 else { return }
        _ = flock(descriptor, LOCK_UN)
        close(descriptor)
        descriptor = -1
    }

    func assertHeld(for expectedURL: URL) throws {
        guard descriptor >= 0, url.standardizedFileURL == expectedURL.standardizedFileURL else {
            throw VMError.vmBusy("The VM staging area can only be recovered while holding its exclusive lock.")
        }
    }

    deinit {
        release()
    }
}

enum LockProbe {
    static func isAvailable(url: URL) throws -> Bool {
        let descriptor = open(url.path, O_CREAT | O_RDWR | O_CLOEXEC, S_IRUSR | S_IWUSR)
        guard descriptor >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        defer { close(descriptor) }
        if flock(descriptor, LOCK_EX | LOCK_NB) == 0 {
            _ = flock(descriptor, LOCK_UN)
            return true
        }
        if errno == EWOULDBLOCK { return false }
        throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
}
