import Darwin
import Foundation

/// The names earlier versions of the app used: VMs in ~/Library/Application Support/r5d/macos-vms as `<name>.r5dvm`,
/// caches and locks named dev.r5d.macos-vm, the app R5DMacOSVM.app, and a VM's setup folder `r5d Setup`. This version
/// reads them only to move a Mac's VMs to its own storage (StorageMove).
enum EarlierNames {
    static let productFolder = "r5d"
    static let bundleExtension = "r5dvm"
    static let cacheName = "dev.r5d.macos-vm"
    static let executableName = "R5DMacOSVM"
    static let setupFolderName = "r5d Setup"
    static let environmentFile = ".r5d-environment"
    /// The VM a command without a name meant: `r5d-macos`, and `otti-macos` in the last version with this storage.
    static let defaultVMNames = ["r5d-macos", "otti-macos"]
}

/// Where earlier versions kept VMs, restore images and locks.
struct EarlierStorage: Sendable {
    let stateRoot: URL
    let cacheRoot: URL
    let runtimeRoot: URL

    static func defaults(fileManager: FileManager = .default) throws -> EarlierStorage {
        let appSupport = try fileManager.url(
            for: .applicationSupportDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: false
        )
        let caches = try fileManager.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: false)
        return EarlierStorage(
            stateRoot: appSupport.appendingPathComponent("\(EarlierNames.productFolder)/macos-vms", isDirectory: true),
            cacheRoot: caches.appendingPathComponent(EarlierNames.cacheName, isDirectory: true),
            runtimeRoot: fileManager.temporaryDirectory.appendingPathComponent(EarlierNames.cacheName, isDirectory: true)
        )
    }

    var restoreCache: URL { cacheRoot.appendingPathComponent("restore", isDirectory: true) }
    var restoreCacheLockFile: URL { runtimeRoot.appendingPathComponent("restore-cache.lock") }

    func lockFile(for name: String) -> URL {
        runtimeRoot.appendingPathComponent("\(VMPaths.runtimeName(for: name)).lock")
    }
}

/// Moves the VMs of earlier versions to this version's storage, at every command that uses the default storage until
/// none is left: each VM is renamed, never copied, so the move takes no space and no time whatever a VM's size, and
/// works only within one volume. A VM an earlier version of the app runs, or that is in the way of another, stays
/// where it is, and the next command tries again. A moved VM gets this version's setup folder instead of its earlier
/// one, at its move or, when that had no setup folder to give, at a later command while the VM is stopped.
enum StorageMove {
    /// A VM that stays in the earlier storage, with the reason a command that names it gives.
    struct LeftBehind: Sendable {
        let path: URL
        let workerLabel: String?
        let reason: String
    }

    private struct Entry {
        let name: String
        let url: URL
        /// What an interrupted create left, `<name>.creating`, which the next create of the name moves to the Trash.
        let staging: Bool
    }

    static func run(
        into paths: VMPaths,
        from earlier: EarlierStorage,
        setupSource: URL?,
        reporter: ProgressReporter
    ) throws -> [String: LeftBehind] {
        let source = setupSource.flatMap { GuestSetup.isCurrentSetup($0) ? $0 : nil }
        var leftBehind: [String: LeftBehind] = [:]
        if !entries(in: earlier.stateRoot).isEmpty || !restoreImages(in: earlier.restoreCache).isEmpty {
            leftBehind = try moveAll(into: paths, from: earlier, setupSource: source, reporter: reporter)
        }
        if let source {
            replaceEarlierSetupFolders(in: paths, source: source, reporter: reporter)
        }
        return leftBehind
    }

    private static func moveAll(
        into paths: VMPaths,
        from earlier: EarlierStorage,
        setupSource source: URL?,
        reporter: ProgressReporter
    ) throws -> [String: LeftBehind] {
        try paths.prepareRoots()
        let lock = try WaitingLock(url: paths.runtimeRoot.appendingPathComponent("storage-move.lock"))
        defer { lock.release() }

        let use: EarlierAppUse
        do {
            use = try EarlierAppUse.scan(earlierStateRoot: earlier.stateRoot)
        } catch {
            let reason = "it could not be checked whether an earlier version of the app runs it (\(error.localizedDescription))."
            var leftBehind: [String: LeftBehind] = [:]
            for entry in entries(in: earlier.stateRoot) where !entry.staging {
                leftBehind[entry.name] = stay(entry, reason: reason, reporter: reporter)
            }
            return leftBehind
        }

        var leftBehind: [String: LeftBehind] = [:]
        for entry in entries(in: earlier.stateRoot) {
            if let stayed = move(entry, into: paths, from: earlier, use: use, setupSource: source, reporter: reporter),
               !entry.staging {
                leftBehind[entry.name] = stayed
            }
        }
        moveRestoreImages(into: paths, from: earlier, use: use, reporter: reporter)
        removeIfEmpty(earlier.restoreCache)
        removeIfEmpty(earlier.cacheRoot)
        removeIfEmpty(earlier.runtimeRoot)
        removeIfEmpty(earlier.stateRoot)
        removeIfEmpty(earlier.stateRoot.deletingLastPathComponent())
        return leftBehind
    }

    /// Moves one VM; returns why it stays when it does.
    private static func move(
        _ entry: Entry,
        into paths: VMPaths,
        from earlier: EarlierStorage,
        use: EarlierAppUse,
        setupSource: URL?,
        reporter: ProgressReporter
    ) -> LeftBehind? {
        let destination = entry.staging
            ? paths.stateRoot.appendingPathComponent("\(entry.name).creating", isDirectory: true)
            : paths.stateRoot.appendingPathComponent("\(entry.name).\(VMPaths.bundleExtension)", isDirectory: true)
        if let pid = use.process(using: entry.name) {
            return stay(
                entry,
                reason: "an earlier version of the app runs it (process \(pid)). Close its window, then run \(HostCommand.name) again.",
                reporter: reporter
            )
        }
        var info = stat()
        guard lstat(entry.url.path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR, info.st_uid == getuid() else {
            return stay(entry, reason: "it is not a folder of yours.", reporter: reporter)
        }
        if lstat(destination.path, &info) == 0 {
            return stay(
                entry,
                reason: "\(display(destination)) already exists. Rename or delete one of them, then run \(HostCommand.name) again.",
                reporter: reporter
            )
        }

        let earlierLock: VMExclusiveLock
        let currentLock: VMExclusiveLock
        do {
            try VMPaths.createPrivateDirectory(earlier.runtimeRoot)
            earlierLock = try VMExclusiveLock(url: earlier.lockFile(for: entry.name), vmName: entry.name)
        } catch {
            return stay(
                entry,
                reason: "an earlier version of the app is using it. Run \(HostCommand.name) again once it is done.",
                reporter: reporter
            )
        }
        defer { earlierLock.release() }
        do {
            currentLock = try VMExclusiveLock(url: paths.lockFile(for: entry.name), vmName: entry.name)
        } catch {
            return stay(
                entry,
                reason: "another process is using it. Run \(HostCommand.name) again once it is done.",
                reporter: reporter
            )
        }
        defer { currentLock.release() }

        guard renamex_np(entry.url.path, destination.path, UInt32(RENAME_EXCL)) == 0 else {
            let code = errno
            switch code {
            case EEXIST:
                return stay(
                    entry,
                    reason: "\(display(destination)) already exists. Rename or delete one of them, then run \(HostCommand.name) again.",
                    reporter: reporter
                )
            case EXDEV:
                return stay(
                    entry,
                    reason: "it is on another volume than \(display(paths.stateRoot)), where moving it would copy all of its data. Move it to \(display(destination)) yourself, then run \(HostCommand.name) again.",
                    reporter: reporter
                )
            default:
                return stay(entry, reason: "it could not be moved: \(String(cString: strerror(code))).", reporter: reporter)
            }
        }
        // Its earlier lock names a VM that is no longer there.
        unlink(earlier.lockFile(for: entry.name).path)

        if entry.staging {
            reporter.emit(
                "moved",
                vm: entry.name,
                phase: "move",
                message: "Moved what an interrupted create of the VM \(entry.name) left to \(display(destination)).",
                fields: ["from": entry.url.path, "to": destination.path]
            )
            return nil
        }
        var message = "Moved the VM \(entry.name) to \(display(destination))."
        var fields: [String: Any] = ["from": entry.url.path, "to": destination.path]
        let earlierSetup = paths.sharedDirectory(forBundle: destination)
            .appendingPathComponent(EarlierNames.setupFolderName, isDirectory: true)
        guard FileManager.default.fileExists(atPath: earlierSetup.path) else {
            reporter.emit("moved", vm: entry.name, phase: "move", message: message, fields: fields)
            return nil
        }
        guard let setupSource else {
            reporter.emit("moved", vm: entry.name, phase: "move", message: message, fields: fields)
            reporter.emit(
                "warning",
                vm: entry.name,
                phase: "move",
                message: "The VM \(entry.name) keeps its earlier setup folder for now: this app has no current one to give it. Run \(HostCommand.name) to give it one."
            )
            return nil
        }
        do {
            let manifest = try VMManifest.load(from: paths.manifest(forBundle: destination))
            if try GuestSetup.replaceEarlierFolder(
                sharedDirectory: paths.sharedDirectory(forBundle: destination),
                source: setupSource,
                vmName: entry.name,
                workerLabel: manifest.workerLabel
            ) {
                message += " Its setup folder is now \(GuestSetup.folderName)."
                fields["setupFolder"] = GuestSetup.folderName
            }
        } catch {
            // It keeps its earlier folder: replaceEarlierSetupFolders, which runs next, tries again and says why.
            fields["setupFolderError"] = error.localizedDescription
        }
        reporter.emit("moved", vm: entry.name, phase: "move", message: message, fields: fields)
        return nil
    }

    /// Gives each stopped VM of this storage that still has an earlier version's setup folder the current one: a VM
    /// that moved when this app had none to give. A VM that runs, or that another process changes, gets it later.
    private static func replaceEarlierSetupFolders(in paths: VMPaths, source: URL, reporter: ProgressReporter) {
        guard let fileNames = try? FileManager.default.contentsOfDirectory(atPath: paths.stateRoot.path) else { return }
        for fileName in fileNames.sorted() where fileName.hasSuffix(".\(VMPaths.bundleExtension)") {
            let name = String(fileName.dropLast(VMPaths.bundleExtension.count + 1))
            guard let bundle = try? paths.bundle(for: name) else { continue }
            let sharedDirectory = paths.sharedDirectory(forBundle: bundle)
            let earlierSetup = sharedDirectory.appendingPathComponent(EarlierNames.setupFolderName, isDirectory: true)
            guard FileManager.default.fileExists(atPath: earlierSetup.path) else { continue }
            try? VMPaths.createPrivateDirectory(paths.runtimeRoot)
            guard let lock = try? VMExclusiveLock(url: paths.lockFile(for: name), vmName: name) else { continue }
            defer { lock.release() }
            do {
                let manifest = try VMManifest.load(from: paths.manifest(forBundle: bundle))
                if try GuestSetup.replaceEarlierFolder(
                    sharedDirectory: sharedDirectory,
                    source: source,
                    vmName: name,
                    workerLabel: manifest.workerLabel
                ) {
                    reporter.emit(
                        "state",
                        vm: name,
                        phase: "setup",
                        message: "The VM \(name)'s setup folder is now \(GuestSetup.folderName).",
                        fields: ["setupFolder": GuestSetup.folderName]
                    )
                }
            } catch {
                reporter.emit(
                    "warning",
                    vm: name,
                    phase: "setup",
                    message: "The VM \(name) keeps its earlier setup folder for now: \(error.localizedDescription)"
                )
            }
        }
    }

    private static func stay(_ entry: Entry, reason: String, reporter: ProgressReporter) -> LeftBehind {
        let what = entry.staging ? "What an interrupted create of the VM \(entry.name) left" : "The VM \(entry.name)"
        reporter.emit(
            "warning",
            vm: entry.name,
            phase: "move",
            message: "\(what) stays at \(display(entry.url)) for now: \(reason)",
            fields: ["path": entry.url.path]
        )
        let manifest = try? VMManifest.load(from: entry.url.appendingPathComponent("manifest.json"))
        return LeftBehind(path: entry.url, workerLabel: manifest?.workerLabel, reason: reason)
    }

    /// The restore images an interrupted or kept download left in the earlier cache move with the VMs.
    private static func moveRestoreImages(
        into paths: VMPaths,
        from earlier: EarlierStorage,
        use: EarlierAppUse,
        reporter: ProgressReporter
    ) {
        let images = restoreImages(in: earlier.restoreCache)
        guard !images.isEmpty else { return }
        if let pid = use.unknown ?? use.restoreCache {
            reporter.emit(
                "warning",
                phase: "move",
                message: "The restore images at \(display(earlier.restoreCache)) stay there for now: an earlier version of the app may be using them (process \(pid))."
            )
            return
        }
        do {
            try VMPaths.createPrivateDirectory(earlier.runtimeRoot)
            let earlierLock = try VMExclusiveLock(url: earlier.restoreCacheLockFile, vmName: "restore-image cache")
            defer { earlierLock.release() }
            let currentLock = try VMExclusiveLock(url: paths.restoreCacheLockFile(), vmName: "restore-image cache")
            defer { currentLock.release() }
            let destination = try paths.prepareRestoreCache()
            for image in images {
                let target = destination.appendingPathComponent(image.lastPathComponent)
                guard renamex_np(image.path, target.path, UInt32(RENAME_EXCL)) == 0 else {
                    // The current cache has its own copy, or it can't move: it stays for `cache prune`.
                    continue
                }
                reporter.emit(
                    "moved",
                    phase: "move",
                    message: "Moved the restore image \(image.lastPathComponent) to \(display(destination)).",
                    fields: ["from": image.path, "to": target.path]
                )
            }
            // The earlier lock file goes with the last restore image it guarded.
            if restoreImages(in: earlier.restoreCache).isEmpty {
                unlink(earlier.restoreCacheLockFile.path)
            }
        } catch {
            reporter.emit(
                "warning",
                phase: "move",
                message: "The restore images at \(display(earlier.restoreCache)) stay there for now: \(error.localizedDescription)"
            )
        }
    }

    /// The VMs (and what interrupted creates left) in a storage folder of earlier versions; empty when there is none.
    private static func entries(in root: URL) -> [Entry] {
        var info = stat()
        guard lstat(root.path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR,
              let names = try? FileManager.default.contentsOfDirectory(atPath: root.path) else { return [] }
        return names.sorted().compactMap { fileName -> Entry? in
            let url = root.appendingPathComponent(fileName, isDirectory: true)
            let staging: Bool
            let name: String
            if fileName.hasSuffix(".\(EarlierNames.bundleExtension)") {
                name = String(fileName.dropLast(EarlierNames.bundleExtension.count + 1))
                staging = false
            } else if fileName.hasSuffix(".creating") {
                name = String(fileName.dropLast(".creating".count))
                staging = true
            } else {
                return nil
            }
            let range = NSRange(name.startIndex..<name.endIndex, in: name)
            guard VMPaths.namePattern.firstMatch(in: name, range: range)?.range == range else { return nil }
            return Entry(name: name, url: url, staging: staging)
        }
    }

    private static func restoreImages(in directory: URL) -> [URL] {
        var info = stat()
        guard lstat(directory.path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR,
              let names = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else { return [] }
        return names.sorted().compactMap { name in
            let url = directory.appendingPathComponent(name)
            guard url.pathExtension == "ipsw" || url.pathExtension == "partial",
                  lstat(url.path, &info) == 0, info.st_mode & S_IFMT == S_IFREG else { return nil }
            return url
        }
    }

    /// Removes a folder of earlier versions once nothing is left in it but Finder's .DS_Store.
    private static func removeIfEmpty(_ directory: URL) {
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: directory.path),
              names.allSatisfy({ $0 == ".DS_Store" }) else { return }
        if names.contains(".DS_Store") { unlink(directory.appendingPathComponent(".DS_Store").path) }
        rmdir(directory.path)
    }

    /// `cache prune` removes the cache of earlier versions too, with their native runners and any restore image the
    /// move left there, unless an earlier version of the app runs from a runner there. Returns whether it did.
    static func removeEarlierCache(_ earlier: EarlierStorage, reporter: ProgressReporter) -> Bool {
        var info = stat()
        guard lstat(earlier.cacheRoot.path, &info) == 0 else { return false }
        guard info.st_mode & S_IFMT == S_IFDIR, info.st_uid == getuid() else {
            reporter.emit(
                "warning",
                phase: "cache",
                message: "\(display(earlier.cacheRoot)) stays: it is not a folder of yours."
            )
            return false
        }
        do {
            let cachePrefix = earlier.cacheRoot.resolvingSymlinksInPath().path + "/"
            for pid in try EarlierAppUse.processIDs(command: EarlierNames.executableName) {
                // A process whose executable can't be read may be running from there too.
                let executable = EarlierAppUse.executablePath(of: pid)
                guard executable == nil || executable!.hasPrefix(cachePrefix) else { continue }
                reporter.emit(
                    "warning",
                    phase: "cache",
                    message: "The cache of earlier versions at \(display(earlier.cacheRoot)) stays while an earlier version of the app runs from it (process \(pid))."
                )
                return false
            }
            try FileManager.default.removeItem(at: earlier.cacheRoot)
            return true
        } catch {
            reporter.emit(
                "warning",
                phase: "cache",
                message: "Could not remove the cache of earlier versions at \(display(earlier.cacheRoot)): \(error.localizedDescription)"
            )
            return false
        }
    }

    static func display(_ url: URL) -> String {
        (url.path as NSString).abbreviatingWithTildeInPath
    }
}

/// The processes of this user that run an earlier version's app on the earlier storage this one moves from, and the
/// VMs they may be using, so that the move leaves those where they are. Each earlier version locked a VM while it used
/// it, but its locks are files in $TMPDIR, which macOS cleans up: the processes themselves are the reliable sign.
struct EarlierAppUse {
    /// The VMs earlier versions of the app name, each with a process that names it.
    var vms: [String: pid_t] = [:]
    /// A process whose arguments can't be read, which may be using any VM.
    var unknown: pid_t?
    /// A process that may be downloading a restore image.
    var restoreCache: pid_t?

    func process(using name: String) -> pid_t? { unknown ?? vms[name] }

    static func scan(earlierStateRoot: URL) throws -> EarlierAppUse {
        var use = EarlierAppUse()
        let root = canonicalPath(earlierStateRoot)
        for pid in try processIDs(command: EarlierNames.executableName) where pid != getpid() {
            guard let process = ProcessArguments(pid: pid) else {
                if kill(pid, 0) == 0 { use.unknown = pid }
                continue
            }
            guard storageRoot(arguments: process.arguments, environment: process.environment) == root else { continue }
            let (names, usesRestoreCache) = vmUse(arguments: Array(process.arguments.dropFirst()))
            for name in names { use.vms[name] = pid }
            if usesRestoreCache { use.restoreCache = pid }
        }
        return use
    }

    /// The storage an earlier version's process uses: its --state-root, else the default storage of its home, which the
    /// app takes from CFFIXED_USER_HOME when it is set and else from the account.
    static func storageRoot(arguments: [String], environment: [String: String]) -> String {
        if let index = arguments.firstIndex(of: "--state-root"), arguments.indices.contains(index + 1) {
            return canonicalPath(URL(fileURLWithPath: arguments[index + 1], isDirectory: true))
        }
        let home = environment["CFFIXED_USER_HOME"].flatMap { $0.isEmpty ? nil : $0 } ?? accountHome()
        return canonicalPath(
            URL(fileURLWithPath: home, isDirectory: true)
                .appendingPathComponent("Library/Application Support/\(EarlierNames.productFolder)/macos-vms", isDirectory: true)
        )
    }

    /// The VMs a command of an earlier version may use, and whether it may use the restore-image cache.
    static func vmUse(arguments: [String]) -> (names: [String], restoreCache: Bool) {
        var command: String?
        var name: String?
        var index = 0
        while index < arguments.count {
            switch arguments[index] {
            case "--json":
                index += 1
            case "--state-root":
                index += 2
            case "--name":
                if arguments.indices.contains(index + 1) { name = arguments[index + 1] }
                index += 2
            default:
                if command == nil { command = arguments[index] }
                index += 1
            }
        }
        let names = name.map { [$0] } ?? EarlierNames.defaultVMNames
        switch command {
        case "create": return (names, true)
        case "run", "start", "status", "stop", "delete-check", "delete": return (names, false)
        case "cache": return ([], true)
        default: return ([], false)
        }
    }

    private static func canonicalPath(_ url: URL) -> String {
        url.standardizedFileURL.resolvingSymlinksInPath().path
    }

    private static func accountHome() -> String {
        guard let entry = getpwuid(getuid()), let directory = entry.pointee.pw_dir else { return NSHomeDirectory() }
        return String(cString: directory)
    }

    /// The executable a process runs, with symbolic links resolved; nil when it can't be read.
    static func executablePath(of pid: pid_t) -> String? {
        var buffer = [UInt8](repeating: 0, count: 4 * Int(MAXPATHLEN))
        guard proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 else { return nil }
        let path = String(decoding: buffer.prefix { $0 != 0 }, as: UTF8.self)
        return URL(fileURLWithPath: path).resolvingSymlinksInPath().path
    }

    /// This user's processes whose command, as the kernel records it, is `command`; zombies left out.
    static func processIDs(command: String) throws -> [pid_t] {
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_UID, Int32(bitPattern: getuid())]
        let stride = MemoryLayout<kinfo_proc>.stride
        for _ in 0..<5 {
            var size = 0
            guard sysctl(&mib, u_int(mib.count), nil, &size, nil, 0) == 0 else {
                throw VMError.runtime("Could not list processes: \(String(cString: strerror(errno))).")
            }
            var processes = [kinfo_proc](repeating: kinfo_proc(), count: size / stride + 32)
            size = processes.count * stride
            if sysctl(&mib, u_int(mib.count), &processes, &size, nil, 0) == 0 {
                return processes.prefix(size / stride).compactMap { process in
                    guard process.kp_proc.p_stat != CChar(SZOMB) else { return nil }
                    let name = withUnsafeBytes(of: process.kp_proc.p_comm) { bytes in
                        String(decoding: bytes.prefix { $0 != 0 }, as: UTF8.self)
                    }
                    return name == command ? process.kp_proc.p_pid : nil
                }
            }
            guard errno == ENOMEM else {
                throw VMError.runtime("Could not list processes: \(String(cString: strerror(errno))).")
            }
        }
        throw VMError.runtime("Could not list processes: the list kept growing.")
    }
}

/// A process's arguments and environment, as the kernel keeps them (KERN_PROCARGS2).
struct ProcessArguments {
    let arguments: [String]
    let environment: [String: String]

    init?(pid: pid_t) {
        var argumentsMax: Int32 = 0
        var size = MemoryLayout<Int32>.size
        var maxMib: [Int32] = [CTL_KERN, KERN_ARGMAX]
        guard sysctl(&maxMib, 2, &argumentsMax, &size, nil, 0) == 0, argumentsMax > 0 else { return nil }
        var buffer = [UInt8](repeating: 0, count: Int(argumentsMax))
        size = buffer.count
        var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
        guard sysctl(&mib, 3, &buffer, &size, nil, 0) == 0, size > MemoryLayout<Int32>.size else { return nil }
        let count = Int(buffer.withUnsafeBytes { $0.load(as: Int32.self) })
        var index = MemoryLayout<Int32>.size
        // The executable's path, then the padding before argv[0].
        while index < size, buffer[index] != 0 { index += 1 }
        while index < size, buffer[index] == 0 { index += 1 }
        func next() -> String? {
            guard index < size else { return nil }
            let start = index
            while index < size, buffer[index] != 0 { index += 1 }
            let value = String(decoding: buffer[start..<index], as: UTF8.self)
            index += 1
            return value
        }
        var arguments: [String] = []
        for _ in 0..<count {
            guard let argument = next() else { return nil }
            arguments.append(argument)
        }
        var environment: [String: String] = [:]
        while let entry = next(), !entry.isEmpty {
            guard let separator = entry.firstIndex(of: "=") else { continue }
            let key = String(entry[..<separator])
            if environment[key] == nil { environment[key] = String(entry[entry.index(after: separator)...]) }
        }
        self.arguments = arguments
        self.environment = environment
    }
}

/// A lock that waits for another process of this version to finish its move.
private final class WaitingLock {
    private var descriptor: Int32

    init(url: URL) throws {
        descriptor = open(url.path, O_CREAT | O_RDWR | O_CLOEXEC, S_IRUSR | S_IWUSR)
        guard descriptor >= 0 else {
            throw VMError.runtime("Could not open \(url.path): \(String(cString: strerror(errno))).")
        }
        while flock(descriptor, LOCK_EX) != 0 {
            guard errno == EINTR else {
                let message = String(cString: strerror(errno))
                close(descriptor)
                descriptor = -1
                throw VMError.runtime("Could not lock \(url.path): \(message).")
            }
        }
    }

    func release() {
        guard descriptor >= 0 else { return }
        _ = flock(descriptor, LOCK_UN)
        close(descriptor)
        descriptor = -1
    }

    deinit { release() }
}
