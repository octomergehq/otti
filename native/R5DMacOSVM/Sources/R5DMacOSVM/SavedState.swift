import Darwin
import Foundation

/// What the VM's configuration needs for the state in a file to be restored: Virtualization restores a state only into the
/// configuration it was saved from. It is noted on the file itself, which a version of this app that doesn't know of it
/// replaces with one that has no note.
enum SavedState {
    /// The VM had the virtio socket through which its programs use its own screen (ScreenSocket).
    private static let screenSocket = "dev.octomerge.macos-vm.screen-socket"

    static func note(screenSocket hasScreenSocket: Bool, on file: URL) throws {
        guard hasScreenSocket else { return }
        guard setxattr(file.path, screenSocket, "1", 1, 0, 0) == 0 else {
            throw VMError.runtime("Could not note the VM's configuration on \(file.path): \(String(cString: strerror(errno))).")
        }
    }

    static func hasScreenSocket(_ file: URL) -> Bool {
        getxattr(file.path, screenSocket, nil, 0, 0, 0) >= 0
    }
}
