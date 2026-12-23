import Darwin
import Foundation
@preconcurrency import Virtualization

@MainActor
final class VMInstaller {
    private let paths: VMPaths
    private let reporter: ProgressReporter

    init(paths: VMPaths, reporter: ProgressReporter) {
        self.paths = paths
        self.reporter = reporter
    }

    func create(_ options: CreateOptions) async throws -> URL {
        try paths.prepareRoots()
        try paths.validateName(options.name)
        let workerLabel = options.workerLabel ?? "macos-vm"
        try paths.validateName(workerLabel)
        let finalBundle = try paths.bundle(for: options.name)
        let creatingBundle = try paths.temporaryBundle(for: options.name)
        let lock = try VMExclusiveLock(url: paths.lockFile(for: options.name), vmName: options.name)
        defer { lock.release() }

        guard !FileManager.default.fileExists(atPath: finalBundle.path) else {
            throw VMError.vmAlreadyExists("VM \(options.name) already exists at \(finalBundle.path).")
        }
        if let recovery = try VMStagingRecovery.recoverIfNeeded(
            paths: paths,
            name: options.name,
            holding: lock
        ) {
            reporter.emit(
                "warning",
                vm: options.name,
                phase: "recovery",
                message: "Moved incomplete staging data from an interrupted create to Trash and restarting from scratch. The restore-image download cache will be reused when compatible.",
                fields: [
                    "stagingPath": recovery.stagingURL.path,
                    "trashPath": recovery.trashURL?.path ?? "",
                ]
            )
        }
        let restoreCacheLock: VMExclusiveLock?
        if options.ipsw == nil {
            _ = try paths.prepareRestoreCache()
            restoreCacheLock = try VMExclusiveLock(
                url: paths.restoreCacheLockFile(),
                vmName: "restore-image cache"
            )
        } else {
            restoreCacheLock = nil
        }
        defer { restoreCacheLock?.release() }

        reporter.emit("progress", vm: options.name, phase: "restore_image", message: "Resolving a compatible macOS restore image…")
        let resolved = try await resolveRestoreImage(options: options)
        guard resolved.image.isSupported, let requirements = resolved.image.mostFeaturefulSupportedConfiguration else {
            throw VMError.invalidConfiguration("The selected macOS restore image is not supported by this Mac.")
        }
        let defaults = VMConfigurationFactory.defaultResources(requirements: requirements)
        let cpuCount = options.cpuCount ?? defaults.cpuCount
        let memoryBytes = options.memoryBytes ?? defaults.memoryBytes
        let diskBytes = options.diskBytes ?? VMConfigurationFactory.defaultDiskBytes
        if options.memoryBytes == nil, let warning = defaults.memoryWarning {
            reporter.emit("warning", vm: options.name, phase: "resources", message: warning)
        }
        try VMConfigurationFactory.validateResources(cpuCount: cpuCount, memoryBytes: memoryBytes, requirements: requirements)

        do {
            try FileManager.default.createDirectory(at: creatingBundle, withIntermediateDirectories: false)
            guard chmod(creatingBundle.path, 0o700) == 0 else { throw POSIXError(.EACCES) }
            try GuestSetup.install(
                source: options.bootstrapDirectory ?? locateBootstrapDirectory(),
                sharedDirectory: paths.sharedDirectory(forBundle: creatingBundle),
                vmName: options.name,
                workerLabel: workerLabel
            )
            try VMConfigurationFactory.createSparseRAWDisk(at: paths.disk(forBundle: creatingBundle), size: diskBytes)
            let newPlatform = try VMConfigurationFactory.makeNewPlatform(
                requirements: requirements,
                bundle: creatingBundle,
                paths: paths
            )
            var manifest = VMManifest(
                name: options.name,
                workerLabel: workerLabel,
                cpuCount: cpuCount,
                memoryBytes: memoryBytes,
                diskBytes: diskBytes,
                installState: .installing,
                restoreImage: VMManifest.RestoreImage(
                    version: Self.versionString(resolved.image.operatingSystemVersion),
                    build: resolved.image.buildVersion,
                    sourceURL: resolved.sourceURL?.absoluteString
                ),
                macAddress: VMConfigurationFactory.newMACAddress()
            )
            try manifest.write(to: paths.manifest(forBundle: creatingBundle))
            let configuration = try VMConfigurationFactory.configuration(
                manifest: manifest,
                platform: newPlatform.platform,
                bundle: creatingBundle,
                paths: paths
            )
            let virtualMachine = VZVirtualMachine(configuration: configuration)
            let installer = VZMacOSInstaller(virtualMachine: virtualMachine, restoringFromImageAt: resolved.localURL)
            reporter.emit("progress", vm: options.name, phase: "install", fraction: 0, message: "Installing macOS…")
            let observation = installer.progress.observe(\.fractionCompleted, options: [.initial, .new]) { [reporter] progress, _ in
                reporter.emit(
                    "progress",
                    vm: options.name,
                    phase: "install",
                    fraction: progress.fractionCompleted,
                    message: "Installing macOS…"
                )
            }
            defer { observation.invalidate() }
            do {
                try await installer.install()
            } catch {
                manifest.installState = .failed
                manifest.updatedAt = Date()
                try? manifest.write(to: paths.manifest(forBundle: creatingBundle))
                throw VMError.installation("macOS installation failed: \(error.localizedDescription)")
            }
            manifest.installState = .installed
            manifest.updatedAt = Date()
            try manifest.write(to: paths.manifest(forBundle: creatingBundle))
            try FileManager.default.moveItem(at: creatingBundle, to: finalBundle)
            if resolved.downloaded, !options.keepIPSW {
                try? FileManager.default.removeItem(at: resolved.localURL)
            }
            reporter.emit("progress", vm: options.name, phase: "install", fraction: 1, message: "macOS installation complete.")
            return finalBundle
        } catch {
            // Keep staging for diagnosis. A later locked retry validates it and moves it to Trash.
            throw error
        }
    }

    private struct ResolvedRestoreImage {
        let image: VZMacOSRestoreImage
        let localURL: URL
        let sourceURL: URL?
        let downloaded: Bool
    }

    private func latestSupportedRestoreImage() async throws -> VZMacOSRestoreImage {
        try await VZMacOSRestoreImage.latestSupported
    }

    private func loadRestoreImage(from url: URL) async throws -> VZMacOSRestoreImage {
        try await VZMacOSRestoreImage.image(from: url)
    }

    private func resolveRestoreImage(options: CreateOptions) async throws -> ResolvedRestoreImage {
        if let ipsw = options.ipsw {
            guard ipsw.isFileURL, FileManager.default.fileExists(atPath: ipsw.path) else {
                throw VMError.invalidConfiguration("The restore image does not exist at \(ipsw.path).")
            }
            let image = try await loadRestoreImage(from: ipsw)
            return ResolvedRestoreImage(
                image: image,
                localURL: ipsw,
                sourceURL: ipsw.standardizedFileURL,
                downloaded: false
            )
        }
        let remoteImage = try await latestSupportedRestoreImage()
        let remoteURL = remoteImage.url
        let localURL = paths.restoreCacheFile(remoteURL: remoteURL)
        let downloader = ResumableDownload(destination: localURL, reporter: reporter, vmName: options.name)
        let downloadedURL = try await downloader.download(from: remoteURL)
        do {
            let image = try await loadRestoreImage(from: downloadedURL)
            return ResolvedRestoreImage(image: image, localURL: downloadedURL, sourceURL: remoteURL, downloaded: true)
        } catch {
            try? FileManager.default.removeItem(at: downloadedURL)
            throw VMError.download("The downloaded macOS restore image is invalid: \(error.localizedDescription)")
        }
    }

    private func locateBootstrapDirectory() throws -> URL {
        guard let source = GuestSetup.locateSource() else {
            throw VMError.invalidConfiguration(
                "Guest bootstrap assets were not found. Pass --bootstrap-dir or set \(GuestSetup.sourceEnvironmentVariable)."
            )
        }
        return source
    }

    private static func versionString(_ version: OperatingSystemVersion) -> String {
        "\(version.majorVersion).\(version.minorVersion).\(version.patchVersion)"
    }
}
