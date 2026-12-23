import Darwin
import Foundation
@preconcurrency import Virtualization

@MainActor
final class VMManager {
    private let paths: VMPaths
    private let reporter: ProgressReporter
    /// The VMs that stay in the storage of earlier versions for now (StorageMove).
    private let leftBehind: [String: StorageMove.LeftBehind]
    /// The storage of earlier versions, when this command uses the default storage.
    private let earlier: EarlierStorage?

    init(
        paths: VMPaths,
        reporter: ProgressReporter,
        leftBehind: [String: StorageMove.LeftBehind] = [:],
        earlier: EarlierStorage? = nil
    ) {
        self.paths = paths
        self.reporter = reporter
        self.leftBehind = leftBehind
        self.earlier = earlier
    }

    /// The error for a VM that isn't in the storage: one that hasn't moved yet says why.
    private func missing(_ name: String) -> VMError {
        guard let earlier = leftBehind[name] else { return .missingVM("VM \(name) does not exist.") }
        return .vmBusy("VM \(name) is still at \(StorageMove.display(earlier.path)), where earlier versions kept VMs: \(earlier.reason)")
    }

    func doctor() async throws {
#if !arch(arm64)
        throw VMError.unsupportedHost("macOS guests require an Apple-silicon Mac.")
#else
        guard ProcessInfo.processInfo.isOperatingSystemAtLeast(
            OperatingSystemVersion(majorVersion: 14, minorVersion: 0, patchVersion: 0)
        ) else {
            throw VMError.unsupportedHost("\(HostCommand.name) requires macOS 14 or later.")
        }
        guard VZVirtualMachine.isSupported else {
            throw VMError.unsupportedHost("Apple's Virtualization framework is not supported on this Mac.")
        }
        try paths.prepareRoots()
        let executable = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL
        let entitlement = Self.hasVirtualizationEntitlement(executable: executable)
        let image = try await latestSupportedRestoreImage()
        guard let requirements = image.mostFeaturefulSupportedConfiguration else {
            throw VMError.unsupportedHost("Apple did not return a macOS restore configuration supported by this Mac.")
        }
        let defaults = VMConfigurationFactory.defaultResources(requirements: requirements)
        let capacity = try paths.stateRoot.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
            .volumeAvailableCapacityForImportantUsage ?? 0
        let recommendedFreeBytes: Int64 = 40 * 1024 * 1024 * 1024
        if capacity > 0, capacity < recommendedFreeBytes {
            reporter.emit(
                "warning",
                phase: "doctor",
                message: "Less than 40 GiB is available. A macOS restore download and installation may run out of space."
            )
        }
        if !entitlement {
            reporter.emit(
                "warning",
                phase: "doctor",
                message: "The current executable does not contain com.apple.security.virtualization. Development builds need ad-hoc entitlement signing; releases must be Developer ID signed."
            )
        }
        reporter.result(fields: [
            "architecture": "arm64",
            "hostOS": ProcessInfo.processInfo.operatingSystemVersionString,
            "virtualizationSupported": true,
            "virtualizationEntitlement": entitlement,
            "latestRestoreVersion": Self.versionString(image.operatingSystemVersion),
            "latestRestoreBuild": image.buildVersion,
            "defaultCPUCount": defaults.cpuCount,
            "defaultMemoryBytes": defaults.memoryBytes,
            "defaultDiskBytes": VMConfigurationFactory.defaultDiskBytes,
            "minimumCPUCount": requirements.minimumSupportedCPUCount,
            "minimumMemoryBytes": requirements.minimumSupportedMemorySize,
            "maximumHostCPUCount": VZVirtualMachineConfiguration.maximumAllowedCPUCount,
            "maximumHostMemoryBytes": VZVirtualMachineConfiguration.maximumAllowedMemorySize,
            "availableCapacityBytes": capacity,
            "stateRoot": paths.stateRoot.path,
            "cacheRoot": paths.cacheRoot.path,
        ])
#endif
    }

    func create(_ options: CreateOptions) async throws {
        if let earlier = leftBehind[options.name] {
            throw VMError.vmAlreadyExists(
                "A VM named \(options.name) is still at \(StorageMove.display(earlier.path)), where earlier versions kept VMs: \(earlier.reason)"
            )
        }
        try paths.prepareRoots()
        let capacity = try paths.stateRoot.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
            .volumeAvailableCapacityForImportantUsage ?? 0
        let minimumFreeBytes: Int64 = 25 * 1024 * 1024 * 1024
        guard capacity == 0 || capacity >= minimumFreeBytes else {
            throw VMError.invalidConfiguration(
                "At least 25 GiB of currently available disk space is required to download and install macOS."
            )
        }
        let bundle = try await VMInstaller(paths: paths, reporter: reporter).create(options)
        reporter.result(vm: options.name, fields: ["path": bundle.path, "state": "installed"])
        // The synchronous process entry point starts AppKit after this async
        // installation returns; entering NSApplication.run() here would starve
        // every later MainActor job, including the VM boot itself.
    }

    func run(name: String) throws -> Never {
        try paths.prepareRoots()
        let runner: VMRunner
        do {
            runner = try VMRunner(name: name, paths: paths, reporter: reporter)
        } catch VMError.missingVM {
            throw missing(name)
        }
        return try runner.run()
    }

    func status(name: String) throws {
        try paths.prepareRoots()
        let bundle = try paths.bundle(for: name)
        guard FileManager.default.fileExists(atPath: bundle.path) else {
            throw missing(name)
        }
        let lockAvailable = try LockProbe.isAvailable(url: paths.lockFile(for: name))
        if !lockAvailable {
            do {
                let response = try RuntimeControlClient.request(socketURL: paths.socketFile(for: name), command: "status")
                guard response.ok else { throw VMError.runtime(response.message ?? "VM status failed.") }
                reporter.result(vm: name, fields: [
                    "state": response.state ?? "running",
                    "pid": response.pid ?? 0,
                    "path": bundle.path,
                    // A runner from before the KVM doesn't say: it has none.
                    "kvm": response.kvm ?? false,
                ])
                return
            } catch {
                reporter.result(vm: name, fields: ["state": "busy", "path": bundle.path])
                return
            }
        }
        let manifest = try VMManifest.load(from: paths.manifest(forBundle: bundle))
        let state = FileManager.default.fileExists(atPath: paths.savedState(forBundle: bundle).path) ? "saved" : "stopped"
        reporter.result(vm: name, fields: ["state": state, "installState": manifest.installState.rawValue, "path": bundle.path])
    }

    func stop(name: String, force: Bool) throws {
        try paths.prepareRoots()
        let bundle = try paths.bundle(for: name)
        guard FileManager.default.fileExists(atPath: bundle.path) else {
            throw missing(name)
        }
        guard !(try LockProbe.isAvailable(url: paths.lockFile(for: name))) else {
            reporter.result(vm: name, fields: ["state": "stopped", "accepted": false])
            return
        }
        let response = try RuntimeControlClient.request(
            socketURL: paths.socketFile(for: name),
            command: force ? "force-stop" : "stop"
        )
        guard response.ok else { throw VMError.runtime(response.message ?? "VM stop request failed.") }
        reporter.result(vm: name, fields: ["state": response.state ?? "stopping", "accepted": response.accepted ?? true])
    }

    /// Writes setup's account into a stopped VM's disk (GuestProvisioner), with the password read from standard input.
    /// A saved state is discarded first: macOS resumed from it wouldn't know the changes and could write over them.
    func provision(_ options: ProvisionOptions) throws {
        let password = try PasswordInput.read(prompt: "Password for \(options.account.name) in \(options.name): ")
        try paths.prepareRoots()
        let bundle = try paths.bundle(for: options.name)
        guard FileManager.default.fileExists(atPath: bundle.path) else {
            throw missing(options.name)
        }
        let lock = try VMExclusiveLock(url: paths.lockFile(for: options.name), vmName: options.name)
        defer { lock.release() }
        let manifest = try VMManifest.load(from: paths.manifest(forBundle: bundle))
        guard manifest.installState == .installed else {
            throw VMError.invalidVM("macOS isn't installed in VM \(options.name): its installation is \(manifest.installState.rawValue).")
        }
        let savedState = paths.savedState(forBundle: bundle)
        if FileManager.default.fileExists(atPath: savedState.path) {
            try FileManager.default.removeItem(at: savedState)
            reporter.emit(
                "warning",
                vm: options.name,
                phase: "provision",
                message: "Discarded the VM's saved state: macOS in it starts up again, with setup's changes."
            )
        }
        reporter.emit("progress", vm: options.name, phase: "provision", message: "Mounting the VM's disk…")
        let disk = try GuestDisk.attach(image: paths.disk(forBundle: bundle))
        let version: GuestOSVersion
        let result: GuestProvisioner.Result
        do {
            version = disk.systemMountPoint.flatMap(GuestOSVersion.read(systemRoot:))
                ?? GuestOSVersion(product: manifest.restoreImage.version, build: manifest.restoreImage.build)
            reporter.emit("progress", vm: options.name, phase: "provision", message: "Writing the account \(options.account.name)…")
            result = try GuestProvisioner(
                root: disk.dataMountPoint,
                systemRoot: disk.systemMountPoint,
                account: options.account,
                password: password,
                osVersion: version
            ).run()
        } catch {
            try? disk.detach()
            throw error
        }
        try disk.detach()
        reporter.result(vm: options.name, fields: [
            "provisioned": true,
            "account": options.account.name,
            "uid": result.uid,
            "home": result.home,
            "createdAccount": result.createdAccount,
            "privacy": result.privacy,
            "guestVersion": version.product,
            "guestBuild": version.build,
        ])
    }

    func deleteCheck(name: String) throws {
        try paths.prepareRoots()
        let bundle = try validatedDeletableBundle(name: name)
        guard try LockProbe.isAvailable(url: paths.lockFile(for: name)) else {
            throw VMError.vmBusy("VM \(name) is running or being changed and cannot be deleted.")
        }
        _ = try VMManifest.load(from: paths.manifest(forBundle: bundle))
        reporter.result(vm: name, fields: ["safeToDelete": true, "path": bundle.path])
    }

    func delete(name: String, confirmed: Bool, purge: Bool) throws {
        guard confirmed else { throw VMError.usage("Deleting a VM requires --yes.") }
        try paths.prepareRoots()
        let bundle = try validatedDeletableBundle(name: name)
        let lock = try VMExclusiveLock(url: paths.lockFile(for: name), vmName: name)
        defer { lock.release() }
        // Revalidate after taking the lock so start/create/delete cannot race this removal.
        _ = try VMManifest.load(from: paths.manifest(forBundle: bundle))
        if purge {
            try FileManager.default.removeItem(at: bundle)
            reporter.result(vm: name, fields: ["deleted": true, "purged": true, "path": bundle.path])
        } else {
            var resultingURL: NSURL?
            try FileManager.default.trashItem(at: bundle, resultingItemURL: &resultingURL)
            reporter.result(vm: name, fields: [
                "deleted": true,
                "trashed": true,
                "path": bundle.path,
                "trashPath": resultingURL?.path ?? "",
            ])
        }
    }

    func list() throws {
        try paths.prepareRoots()
        let urls = try FileManager.default.contentsOfDirectory(
            at: paths.stateRoot,
            includingPropertiesForKeys: [.isDirectoryKey],
            options: [.skipsHiddenFiles]
        )
        var entries: [[String: Any]] = []
        for url in urls where url.pathExtension == VMPaths.bundleExtension {
            guard let manifest = try? VMManifest.load(from: paths.manifest(forBundle: url)) else { continue }
            let name = manifest.name
            let running = !(try LockProbe.isAvailable(url: paths.lockFile(for: name)))
            let state = running ? "running" : (FileManager.default.fileExists(atPath: paths.savedState(forBundle: url).path) ? "saved" : "stopped")
            entries.append(["name": name, "workerLabel": manifest.workerLabel, "state": state, "path": url.path])
        }
        // A VM that hasn't moved from the storage of earlier versions yet, which the move said why.
        for (name, earlier) in leftBehind {
            entries.append([
                "name": name,
                "workerLabel": earlier.workerLabel ?? "-",
                "state": "not moved",
                "path": earlier.path.path,
            ])
        }
        entries.sort { ($0["name"] as? String ?? "") < ($1["name"] as? String ?? "") }
        reporter.result(fields: ["vms": entries])
    }

    func cachePrune() throws {
        try paths.prepareRoots()
        let lock = try VMExclusiveLock(url: paths.restoreCacheLockFile(), vmName: "restore-image cache")
        defer { lock.release() }
        let restoreDirectory = try paths.prepareRestoreCache()
        let files = try FileManager.default.contentsOfDirectory(
            at: restoreDirectory,
            includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey],
            options: [.skipsHiddenFiles]
        )
        var count = 0
        var bytes: Int64 = 0
        for file in files {
            let values = try file.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
            guard values.isRegularFile == true, file.pathExtension == "ipsw" || file.pathExtension == "partial" else { continue }
            bytes += Int64(values.fileSize ?? 0)
            try FileManager.default.removeItem(at: file)
            count += 1
        }
        var fields: [String: Any] = ["pruned": true, "filesRemoved": count, "bytesRemoved": bytes]
        if let earlier, StorageMove.removeEarlierCache(earlier, reporter: reporter) {
            fields["earlierCacheRemoved"] = earlier.cacheRoot.path
        }
        reporter.result(fields: fields)
    }

    nonisolated static func hasVirtualizationEntitlement(executable: URL) -> Bool {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/codesign")
        process.arguments = ["-d", "--entitlements", ":-", executable.path]
        let output = Pipe()
        process.standardOutput = output
        process.standardError = output
        do { try process.run() } catch { return false }
        process.waitUntilExit()
        let data = output.fileHandleForReading.readDataToEndOfFile()
        return String(decoding: data, as: UTF8.self).contains("com.apple.security.virtualization")
    }

    private static func versionString(_ version: OperatingSystemVersion) -> String {
        "\(version.majorVersion).\(version.minorVersion).\(version.patchVersion)"
    }

    private func validatedDeletableBundle(name: String) throws -> URL {
        let bundle = try paths.bundle(for: name)
        guard FileManager.default.fileExists(atPath: bundle.path) else {
            throw missing(name)
        }
        let standardizedBundle = bundle.standardizedFileURL
        var fileInfo = stat()
        guard lstat(standardizedBundle.path, &fileInfo) == 0 else {
            throw VMError.invalidVM("Could not inspect VM bundle before deletion.")
        }
        guard fileInfo.st_mode & S_IFMT != S_IFLNK else {
            throw VMError.invalidVM("Refusing to delete a symbolic-link VM bundle.")
        }
        let resolvedRootPrefix = paths.stateRoot.resolvingSymlinksInPath().path + "/"
        let resolvedBundle = standardizedBundle.resolvingSymlinksInPath()
        guard resolvedBundle.path.hasPrefix(resolvedRootPrefix),
              standardizedBundle.path.hasSuffix(".\(VMPaths.bundleExtension)") else {
            throw VMError.invalidVM("Refusing to delete an unsafe VM path: \(standardizedBundle.path)")
        }
        return standardizedBundle
    }

    private func latestSupportedRestoreImage() async throws -> VZMacOSRestoreImage {
        try await VZMacOSRestoreImage.latestSupported
    }
}
