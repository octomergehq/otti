import CryptoKit
import Darwin
import Foundation

enum AtomicFile {
    static func write(_ data: Data, to destination: URL, permissions: mode_t) throws {
        let directory = destination.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let temporary = directory.appendingPathComponent(".\(destination.lastPathComponent).\(UUID().uuidString).tmp")
        try data.write(to: temporary, options: .withoutOverwriting)
        guard chmod(temporary.path, permissions) == 0 else {
            try? FileManager.default.removeItem(at: temporary)
            throw POSIXError(.EACCES)
        }
        do {
            _ = try FileManager.default.replaceItemAt(destination, withItemAt: temporary)
        } catch CocoaError.fileNoSuchFile {
            try FileManager.default.moveItem(at: temporary, to: destination)
        } catch {
            if !FileManager.default.fileExists(atPath: destination.path) {
                try FileManager.default.moveItem(at: temporary, to: destination)
            } else {
                try? FileManager.default.removeItem(at: temporary)
                throw error
            }
        }
    }
}

struct VMPaths: Sendable {
    static let namePattern = try! NSRegularExpression(pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$")

    let stateRoot: URL
    let cacheRoot: URL
    let runtimeRoot: URL

    static func defaults(fileManager: FileManager = .default) throws -> VMPaths {
        let appSupport = try fileManager.url(
            for: .applicationSupportDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        let caches = try fileManager.url(
            for: .cachesDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        return VMPaths(
            stateRoot: appSupport.appendingPathComponent("r5d/macos-vms", isDirectory: true),
            cacheRoot: caches.appendingPathComponent("dev.r5d.macos-vm", isDirectory: true),
            runtimeRoot: fileManager.temporaryDirectory.appendingPathComponent("dev.r5d.macos-vm", isDirectory: true)
        )
    }

    init(stateRoot: URL, cacheRoot: URL? = nil, runtimeRoot: URL? = nil) {
        self.stateRoot = stateRoot.standardizedFileURL
        self.cacheRoot = (cacheRoot ?? stateRoot.appendingPathComponent(".cache", isDirectory: true)).standardizedFileURL
        self.runtimeRoot = (runtimeRoot ?? stateRoot.appendingPathComponent(".runtime", isDirectory: true)).standardizedFileURL
    }

    func validateName(_ name: String) throws {
        let range = NSRange(name.startIndex..<name.endIndex, in: name)
        guard Self.namePattern.firstMatch(in: name, range: range)?.range == range else {
            throw VMError.invalidName(
                "VM names must start with a letter or number and contain at most 63 letters, numbers, dots, underscores, or hyphens."
            )
        }
    }

    func prepareRoots() throws {
        try createPrivateDirectory(stateRoot)
        try createPrivateDirectory(cacheRoot)
        try createPrivateDirectory(runtimeRoot)
    }

    func prepareRestoreCache() throws -> URL {
        let restoreDirectory = cacheRoot.appendingPathComponent("restore", isDirectory: true).standardizedFileURL
        guard restoreDirectory.deletingLastPathComponent() == cacheRoot.standardizedFileURL else {
            throw VMError.runtime("Refusing to use an unsafe restore-image cache path.")
        }
        try createPrivateDirectory(restoreDirectory)
        guard restoreDirectory.resolvingSymlinksInPath().deletingLastPathComponent()
            == cacheRoot.resolvingSymlinksInPath().standardizedFileURL else {
            throw VMError.runtime("Refusing to use a restore-image cache outside the managed cache root.")
        }
        return restoreDirectory
    }

    func bundle(for name: String) throws -> URL {
        try validateName(name)
        return stateRoot.appendingPathComponent("\(name).r5dvm", isDirectory: true)
    }

    func temporaryBundle(for name: String) throws -> URL {
        try validateName(name)
        return stateRoot.appendingPathComponent("\(name).creating", isDirectory: true)
    }

    func validatedExistingStagingBundle(for name: String) throws -> URL? {
        let staging = try temporaryBundle(for: name).standardizedFileURL
        let expectedParent = stateRoot.standardizedFileURL
        guard staging.deletingLastPathComponent() == expectedParent,
              staging.lastPathComponent == "\(name).creating" else {
            throw VMError.invalidVM("Refusing to recover an unsafe VM staging path: \(staging.path)")
        }

        var info = stat()
        guard lstat(staging.path, &info) == 0 else {
            if errno == ENOENT { return nil }
            throw VMError.runtime(
                "Could not inspect VM staging data at \(staging.path): \(String(cString: strerror(errno)))."
            )
        }
        let fileType = info.st_mode & S_IFMT
        guard fileType != S_IFLNK else {
            throw VMError.invalidVM("Refusing to recover a symbolic-link VM staging path: \(staging.path)")
        }
        guard fileType == S_IFDIR else {
            throw VMError.invalidVM("Refusing to recover VM staging data that is not a directory: \(staging.path)")
        }
        guard info.st_uid == getuid() else {
            throw VMError.invalidVM("Refusing to recover VM staging data not owned by the current user: \(staging.path)")
        }

        let resolvedRoot = expectedParent.resolvingSymlinksInPath().standardizedFileURL
        let resolvedStaging = staging.resolvingSymlinksInPath().standardizedFileURL
        guard resolvedStaging.deletingLastPathComponent() == resolvedRoot else {
            throw VMError.invalidVM("Refusing to recover VM staging data outside the state root: \(staging.path)")
        }
        return staging
    }

    func manifest(forBundle bundle: URL) -> URL { bundle.appendingPathComponent("manifest.json") }
    func disk(forBundle bundle: URL) -> URL { bundle.appendingPathComponent("Disk.img") }
    func auxiliaryStorage(forBundle bundle: URL) -> URL { bundle.appendingPathComponent("AuxiliaryStorage") }
    func machineIdentifier(forBundle bundle: URL) -> URL { bundle.appendingPathComponent("MachineIdentifier") }
    func hardwareModel(forBundle bundle: URL) -> URL { bundle.appendingPathComponent("HardwareModel") }
    func savedState(forBundle bundle: URL) -> URL { bundle.appendingPathComponent("SaveFile.vzvmsave") }
    func sharedDirectory(forBundle bundle: URL) -> URL { bundle.appendingPathComponent("Shared", isDirectory: true) }
    func bootstrapShare(forBundle bundle: URL) -> URL {
        sharedDirectory(forBundle: bundle).appendingPathComponent("r5d Setup", isDirectory: true)
    }

    func restoreCacheFile(remoteURL: URL) -> URL {
        let rawName = remoteURL.lastPathComponent.isEmpty ? "RestoreImage.ipsw" : remoteURL.lastPathComponent
        return cacheRoot.appendingPathComponent("restore", isDirectory: true).appendingPathComponent(rawName)
    }

    func restoreCacheLockFile() -> URL {
        runtimeRoot.appendingPathComponent("restore-cache.lock")
    }

    func lockFile(for name: String) throws -> URL {
        try validateName(name)
        return runtimeRoot.appendingPathComponent("\(hash(name)).lock")
    }

    func socketFile(for name: String) throws -> URL {
        try validateName(name)
        return runtimeRoot.appendingPathComponent("\(hash(name)).sock")
    }

    private func hash(_ value: String) -> String {
        SHA256.hash(data: Data(value.utf8)).prefix(12).map { String(format: "%02x", $0) }.joined()
    }

    private func createPrivateDirectory(_ url: URL) throws {
        var info = stat()
        if lstat(url.path, &info) == 0, info.st_mode & S_IFMT == S_IFLNK {
            throw VMError.runtime("Refusing to use symbolic-link storage directory at \(url.path).")
        }
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        guard lstat(url.path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR else {
            throw VMError.runtime("Expected a storage directory at \(url.path).")
        }
        guard info.st_uid == getuid() else {
            throw VMError.runtime("Storage directory is not owned by the current user: \(url.path).")
        }
        guard chmod(url.path, 0o700) == 0 else {
            throw POSIXError(.EACCES)
        }
    }
}

struct VMStagingRecoveryResult: Equatable, Sendable {
    let stagingURL: URL
    let trashURL: URL?
}

enum VMStagingRecovery {
    typealias TrashOperation = (URL) throws -> URL?

    static func recoverIfNeeded(
        paths: VMPaths,
        name: String,
        holding lock: VMExclusiveLock,
        trash: TrashOperation = moveToTrash
    ) throws -> VMStagingRecoveryResult? {
        try lock.assertHeld(for: paths.lockFile(for: name))
        guard let staging = try paths.validatedExistingStagingBundle(for: name) else { return nil }
        let trashURL = try trash(staging)
        return VMStagingRecoveryResult(stagingURL: staging, trashURL: trashURL)
    }

    private static func moveToTrash(_ url: URL) throws -> URL? {
        var resultingURL: NSURL?
        try FileManager.default.trashItem(at: url, resultingItemURL: &resultingURL)
        return resultingURL.map { $0 as URL }
    }
}

extension Data {
    static func + (lhs: Data, rhs: Data) -> Data {
        var result = lhs
        result.append(rhs)
        return result
    }
}
