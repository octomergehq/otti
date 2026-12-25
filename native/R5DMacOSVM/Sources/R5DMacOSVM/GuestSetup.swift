import Darwin
import Foundation

/// The guest setup a VM gets: `create` copies the setup folder into the VM's shared directory, which macOS mounts in the
/// guest as /Volumes/My Shared Files, and a person opens its installer there. A VM created by an earlier version, whose
/// folder was `r5d Setup`, gets the current folder when it moves to this version's storage (StorageMove).
enum GuestSetup {
    static let folderName = "Octomerge Setup"
    static let installerName = "Install Octomerge.command"
    /// Where macOS mounts the VM's shared directory in the guest.
    static let guestMountPath = "/Volumes/My Shared Files"
    /// The hidden files that give the installer the VM's name, its worker's label and, for a VM created for another
    /// server, that server (the host CLI writes the last one into the folder it gives create).
    static let vmNameFile = ".otti-vm-name"
    static let workerLabelFile = ".otti-worker-label"
    static let environmentFile = ".otti-environment"
    /// The setup folder to use instead of the app's own: the host CLI names the one in its package for every command.
    static let sourceEnvironmentVariable = "OTTI_MACOS_VM_BOOTSTRAP"

    /// Copies the setup folder `source` into the VM's shared directory, with the VM's name and its worker's label.
    static func install(source: URL, sharedDirectory: URL, vmName: String, workerLabel: String) throws {
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: source.path, isDirectory: &isDirectory), isDirectory.boolValue else {
            throw VMError.invalidConfiguration("Bootstrap directory does not exist at \(source.path).")
        }
        try FileManager.default.createDirectory(at: sharedDirectory, withIntermediateDirectories: true)
        guard chmod(sharedDirectory.path, 0o700) == 0 else { throw POSIXError(.EACCES) }
        try writeFolder(
            source: source,
            destination: sharedDirectory.appendingPathComponent(folderName, isDirectory: true),
            vmName: vmName,
            workerLabel: workerLabel,
            environment: nil
        )
    }

    /// The setup folder this app gives VMs: the one OTTI_MACOS_VM_BOOTSTRAP names, else the app bundle's own, else a
    /// source checkout's when the app runs from its root; nil when there is none.
    static func locateSource() -> URL? {
        if let override = ProcessInfo.processInfo.environment[sourceEnvironmentVariable], !override.isEmpty {
            return URL(fileURLWithPath: override, isDirectory: true)
        }
        let executable = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL
        let bundled = executable
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Resources/bootstrap", isDirectory: true)
        if FileManager.default.fileExists(atPath: bundled.path) { return bundled }
        let development = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
            .appendingPathComponent("packages/r5d-macos-vm/bootstrap", isDirectory: true)
        if FileManager.default.fileExists(atPath: development.path) { return development }
        return nil
    }

    /// Whether `source` is a setup folder with this version's installer, which an earlier VM's folder may be replaced by.
    static func isCurrentSetup(_ source: URL) -> Bool {
        var info = stat()
        return lstat(source.appendingPathComponent(installerName).path, &info) == 0 && info.st_mode & S_IFMT == S_IFREG
    }

    /// Gives a VM created by an earlier version this version's setup folder instead of its `r5d Setup`: a copy of
    /// `source` with the VM's name, its worker's label and the server the VM was created for, if any, then removes the
    /// earlier folder, which holds only copies of that version's setup files. Returns whether it changed the share.
    @discardableResult
    static func replaceEarlierFolder(sharedDirectory: URL, source: URL, vmName: String, workerLabel: String) throws -> Bool {
        let earlier = sharedDirectory.appendingPathComponent(EarlierNames.setupFolderName, isDirectory: true)
        guard isRealDirectory(earlier) else { return false }
        guard isCurrentSetup(source) else {
            throw VMError.invalidConfiguration("The setup folder at \(source.path) has no \(installerName).")
        }
        removeTemporaryFolders(in: sharedDirectory)
        let current = sharedDirectory.appendingPathComponent(folderName, isDirectory: true)
        if !isRealDirectory(current) {
            let environment = try earlierEnvironment(in: earlier)
            let temporary = sharedDirectory.appendingPathComponent(
                "\(temporaryPrefix)\(UUID().uuidString)",
                isDirectory: true
            )
            do {
                try writeFolder(
                    source: source,
                    destination: temporary,
                    vmName: vmName,
                    workerLabel: workerLabel,
                    environment: environment
                )
                guard renamex_np(temporary.path, current.path, UInt32(RENAME_EXCL)) == 0 else {
                    throw VMError.runtime(
                        "Could not name the VM's setup folder \(folderName): \(String(cString: strerror(errno)))."
                    )
                }
            } catch {
                try? FileManager.default.removeItem(at: temporary)
                throw error
            }
        }
        try FileManager.default.removeItem(at: earlier)
        return true
    }

    /// What the VM's window asks a person to do in the guest. A VM that the host CLI's `setup` sets up needs nothing
    /// from a person: the line says where its account's password is, or that setup hasn't finished. A VM without this
    /// version's setup folder keeps the folder it has, which the text then doesn't name.
    static func instructions(bundle: URL, sharedDirectory: URL, vmName: String) -> String {
        if let setup = AutomatedSetup.read(bundle: bundle) {
            guard setup.finished else {
                return "\(HostCommand.name) setup is setting up this VM. If it stopped, run it again."
            }
            return "Set up by \(HostCommand.name) setup. The password of \(setup.account): \(HostCommand.name) password \(vmName)"
        }
        let installer = sharedDirectory
            .appendingPathComponent(folderName, isDirectory: true)
            .appendingPathComponent(installerName)
        guard FileManager.default.fileExists(atPath: installer.path) else {
            return "Finish macOS Setup Assistant, then open the installer in \(guestMountPath) inside the VM."
        }
        return "Finish macOS Setup Assistant, then open \(guestMountPath)/\(folderName)/\(installerName) inside the VM."
    }

    private static let temporaryPrefix = ".\(folderName)."

    private static func writeFolder(
        source: URL,
        destination: URL,
        vmName: String,
        workerLabel: String,
        environment: Data?
    ) throws {
        try FileManager.default.copyItem(at: source, to: destination)
        try AtomicFile.write(
            Data("\(workerLabel)\n".utf8),
            to: destination.appendingPathComponent(workerLabelFile),
            permissions: 0o644
        )
        try AtomicFile.write(Data("\(vmName)\n".utf8), to: destination.appendingPathComponent(vmNameFile), permissions: 0o644)
        if let environment {
            try AtomicFile.write(environment, to: destination.appendingPathComponent(environmentFile), permissions: 0o644)
        }
        let contents = try FileManager.default.contentsOfDirectory(at: destination, includingPropertiesForKeys: nil)
        for file in contents where file.pathExtension == "command" || file.pathExtension == "sh" {
            guard chmod(file.path, 0o755) == 0 else { throw POSIXError(.EACCES) }
        }
    }

    /// The server an earlier VM was created for, from its setup folder's `.r5d-environment`, which has the format of
    /// `.otti-environment` (the guest checks every line again).
    private static func earlierEnvironment(in folder: URL) throws -> Data? {
        let file = folder.appendingPathComponent(EarlierNames.environmentFile)
        var info = stat()
        guard lstat(file.path, &info) == 0 else {
            if errno == ENOENT { return nil }
            throw VMError.invalidVM("Could not read \(file.path): \(String(cString: strerror(errno))).")
        }
        guard info.st_mode & S_IFMT == S_IFREG, info.st_size <= 4_096 else {
            throw VMError.invalidVM("\(file.path) is not a server's settings file.")
        }
        return try Data(contentsOf: file)
    }

    /// Removes what an interrupted replacement left: hidden folders named after the setup folder.
    private static func removeTemporaryFolders(in sharedDirectory: URL) {
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: sharedDirectory.path) else { return }
        for name in names where name.hasPrefix(temporaryPrefix) {
            try? FileManager.default.removeItem(at: sharedDirectory.appendingPathComponent(name, isDirectory: true))
        }
    }

    private static func isRealDirectory(_ url: URL) -> Bool {
        var info = stat()
        return lstat(url.path, &info) == 0 && info.st_mode & S_IFMT == S_IFDIR
    }
}

/// What the host CLI's `setup` wrote into the VM's bundle (setup.json): the account it created, the steps it has
/// finished and the server the VM's worker serves. The window's line and `list` read it; the CLI owns the file.
struct AutomatedSetup {
    static let fileName = "setup.json"
    /// The server of a VM that setup wasn't given another one for.
    static let defaultServer = "https://octomerge.dev"

    var account: String
    /// The item of the account's password in this Mac's login keychain.
    var keychainAccount: String?
    var finished: Bool
    var server: String

    static func read(bundle: URL) -> AutomatedSetup? {
        guard let data = try? Data(contentsOf: bundle.appendingPathComponent(fileName)),
              let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let account = value["account"] as? String,
              account.range(of: "^[a-z_][a-z0-9_.-]{0,30}$", options: .regularExpression) != nil else {
            return nil
        }
        let done = value["done"] as? [String] ?? []
        let environment = value["environment"] as? [String: Any]
        return AutomatedSetup(
            account: account,
            keychainAccount: value["keychainAccount"] as? String,
            finished: done.contains("worker"),
            server: environment?["baseUrl"] as? String ?? defaultServer
        )
    }
}
