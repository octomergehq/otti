import Darwin
import Foundation

/// The guest setup a new VM gets: `create` copies the setup folder into the VM's shared directory, which macOS mounts
/// in the guest as /Volumes/My Shared Files, and a person opens its installer there. A VM keeps the folder it was
/// created with.
enum GuestSetup {
    static let folderName = "Octomerge Setup"
    static let installerName = "Install Octomerge.command"
    /// Where macOS mounts the VM's shared directory in the guest.
    static let guestMountPath = "/Volumes/My Shared Files"
    /// The hidden files that give the installer the VM's name and its worker's label.
    static let vmNameFile = ".otti-vm-name"
    static let workerLabelFile = ".otti-worker-label"

    /// Copies the setup folder `source` into the VM's shared directory, with the VM's name and its worker's label.
    static func install(source: URL, sharedDirectory: URL, vmName: String, workerLabel: String) throws {
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: source.path, isDirectory: &isDirectory), isDirectory.boolValue else {
            throw VMError.invalidConfiguration("Bootstrap directory does not exist at \(source.path).")
        }
        try FileManager.default.createDirectory(at: sharedDirectory, withIntermediateDirectories: true)
        guard chmod(sharedDirectory.path, 0o700) == 0 else { throw POSIXError(.EACCES) }
        let destination = sharedDirectory.appendingPathComponent(folderName, isDirectory: true)
        try FileManager.default.copyItem(at: source, to: destination)
        try AtomicFile.write(
            Data("\(workerLabel)\n".utf8),
            to: destination.appendingPathComponent(workerLabelFile),
            permissions: 0o644
        )
        try AtomicFile.write(Data("\(vmName)\n".utf8), to: destination.appendingPathComponent(vmNameFile), permissions: 0o644)
        let contents = try FileManager.default.contentsOfDirectory(at: destination, includingPropertiesForKeys: nil)
        for file in contents where file.pathExtension == "command" || file.pathExtension == "sh" {
            guard chmod(file.path, 0o755) == 0 else { throw POSIXError(.EACCES) }
        }
    }

    /// What the VM's window asks a person to do in the guest. A VM created before its setup folder had this name keeps
    /// the folder it has, which the text then doesn't name.
    static func instructions(sharedDirectory: URL) -> String {
        let installer = sharedDirectory
            .appendingPathComponent(folderName, isDirectory: true)
            .appendingPathComponent(installerName)
        guard FileManager.default.fileExists(atPath: installer.path) else {
            return "Finish macOS Setup Assistant, then open the installer in \(guestMountPath) inside the VM."
        }
        return "Finish macOS Setup Assistant, then open \(guestMountPath)/\(folderName)/\(installerName) inside the VM."
    }
}
