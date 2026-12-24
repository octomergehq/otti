import Darwin
import Foundation

/// A stopped VM's disk image attached on this Mac, with its macOS Data volume mounted, so that setup can write into it
/// before the VM boots again (GuestProvisioner). `detach()` unmounts what it mounted and detaches the image; call it
/// on every path.
final class GuestDisk {
    /// The image's whole disk, such as disk7.
    let wholeDisk: String
    /// The Data volume's device, such as disk8s5, and where it is mounted.
    let dataVolume: String
    let dataMountPoint: URL
    /// The System volume's device and its read-only mount, when it could be mounted.
    let systemVolume: String?
    private(set) var systemMountPoint: URL?
    private let temporaryRoot: URL
    private var detached = false

    private init(
        wholeDisk: String,
        dataVolume: String,
        dataMountPoint: URL,
        systemVolume: String?,
        systemMountPoint: URL?,
        temporaryRoot: URL
    ) {
        self.wholeDisk = wholeDisk
        self.dataVolume = dataVolume
        self.dataMountPoint = dataMountPoint
        self.systemVolume = systemVolume
        self.systemMountPoint = systemMountPoint
        self.temporaryRoot = temporaryRoot
    }

    /// Attaches `image` (a VM's raw Disk.img) read-write without mounting anything, finds the macOS container's Data
    /// and System volumes, and mounts Data read-write and System read-only under a private folder, hidden from
    /// Finder.
    static func attach(image: URL) throws -> GuestDisk {
        let plist = try ToolCommand.plist("/usr/bin/hdiutil", [
            "attach", "-plist", "-nomount", "-readwrite", "-noverify", "-noautofsck",
            "-imagekey", "diskimage-class=CRawDiskImage",
            image.path,
        ])
        guard let wholeDisk = Self.wholeDisk(fromAttach: plist) else {
            if let device = Self.devices(fromAttach: plist).first {
                _ = try? ToolCommand.run("/usr/bin/hdiutil", ["detach", "-force", "/dev/\(device.name)"])
            }
            throw VMError.runtime("hdiutil attached \(image.path) but reported no partitioned disk for it.")
        }
        var temporaryRoot: URL?
        do {
            let volumes = try Self.macOSVolumes(onDisk: wholeDisk, apfsList: try ToolCommand.plist("/usr/sbin/diskutil", ["apfs", "list", "-plist"]))
            let root = FileManager.default.temporaryDirectory
                .appendingPathComponent("otti-macos-vm-provision-\(UUID().uuidString)", isDirectory: true)
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
            guard chmod(root.path, 0o700) == 0 else { throw POSIXError(.EACCES) }
            temporaryRoot = root
            let dataMountPoint = try mount(volume: volumes.data, at: root.appendingPathComponent("Data", isDirectory: true), readOnly: false)
            let systemMountPoint = volumes.system.flatMap {
                try? mount(volume: $0, at: root.appendingPathComponent("System", isDirectory: true), readOnly: true)
            }
            return GuestDisk(
                wholeDisk: wholeDisk,
                dataVolume: volumes.data,
                dataMountPoint: dataMountPoint,
                systemVolume: volumes.system,
                systemMountPoint: systemMountPoint,
                temporaryRoot: root
            )
        } catch {
            _ = try? ToolCommand.run("/usr/bin/hdiutil", ["detach", "-force", "/dev/\(wholeDisk)"])
            if let temporaryRoot { try? FileManager.default.removeItem(at: temporaryRoot) }
            throw error
        }
    }

    /// Unmounts the volumes and detaches the image. Safe to call more than once.
    func detach() throws {
        guard !detached else { return }
        if let systemMountPoint {
            _ = try? ToolCommand.run("/usr/sbin/diskutil", ["unmount", systemMountPoint.path])
        }
        _ = try? ToolCommand.run("/usr/sbin/diskutil", ["unmount", dataMountPoint.path])
        do {
            _ = try ToolCommand.run("/usr/bin/hdiutil", ["detach", "/dev/\(wholeDisk)"])
        } catch {
            _ = try ToolCommand.run("/usr/bin/hdiutil", ["detach", "-force", "/dev/\(wholeDisk)"])
        }
        detached = true
        // Only empty mount-point folders remain; removing a folder something is still mounted on fails, which keeps it.
        for name in ["Data", "System"] {
            _ = rmdir(temporaryRoot.appendingPathComponent(name).path)
        }
        _ = rmdir(temporaryRoot.path)
    }

    /// The image's whole disk in what `hdiutil attach -plist` reports: the one with the partition map. hdiutil also
    /// lists the whole disks macOS makes for the image's APFS containers, and lists them all in no particular order.
    static func wholeDisk(fromAttach plist: [String: Any]) -> String? {
        devices(fromAttach: plist).first { $0.content == "GUID_partition_scheme" }?.name
    }

    /// The devices `hdiutil attach -plist` reports, such as disk7, and what each holds.
    private static func devices(fromAttach plist: [String: Any]) -> [(name: String, content: String?)] {
        (plist["system-entities"] as? [[String: Any]] ?? []).compactMap { entity in
            guard let device = entity["dev-entry"] as? String else { return nil }
            return (device.replacingOccurrences(of: "/dev/", with: ""), entity["content-hint"] as? String)
        }
    }

    /// The Data and System volumes of the macOS installation on `wholeDisk`, from `diskutil apfs list -plist`: the
    /// container on one of the disk's partitions that holds a volume with the Data role.
    static func macOSVolumes(onDisk wholeDisk: String, apfsList: [String: Any]) throws -> (data: String, system: String?) {
        let containers = apfsList["Containers"] as? [[String: Any]] ?? []
        for container in containers {
            let stores = (container["PhysicalStores"] as? [[String: Any]] ?? []).compactMap { $0["DeviceIdentifier"] as? String }
                + [container["DesignatedPhysicalStore"] as? String].compactMap { $0 }
            guard stores.contains(where: { $0.hasPrefix("\(wholeDisk)s") }) else { continue }
            var data: String?
            var system: String?
            for volume in container["Volumes"] as? [[String: Any]] ?? [] {
                guard let device = volume["DeviceIdentifier"] as? String else { continue }
                let roles = volume["Roles"] as? [String] ?? []
                if data == nil, roles.contains("Data") { data = device }
                if system == nil, roles.contains("System") { system = device }
            }
            if let data { return (data, system) }
        }
        throw VMError.invalidVM("The VM's disk has no macOS Data volume. Is macOS installed in it?")
    }

    private static func mount(volume: String, at mountPoint: URL, readOnly: Bool) throws -> URL {
        try FileManager.default.createDirectory(at: mountPoint, withIntermediateDirectories: false)
        var arguments = ["mount"]
        if readOnly { arguments.append("readOnly") }
        arguments += ["-mountOptions", "nobrowse", "-mountPoint", mountPoint.path, volume]
        _ = try ToolCommand.run("/usr/sbin/diskutil", arguments)
        let info = try ToolCommand.plist("/usr/sbin/diskutil", ["info", "-plist", volume])
        guard let path = info["MountPoint"] as? String, !path.isEmpty else {
            throw VMError.runtime("diskutil mounted \(volume) but reported no mount point for it.")
        }
        return URL(fileURLWithPath: path, isDirectory: true)
    }
}

/// Runs a command-line tool and returns its standard output, or throws with its standard error.
enum ToolCommand {
    @discardableResult
    static func run(_ executable: String, _ arguments: [String], input: Data? = nil) throws -> Data {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments
        let output = Pipe()
        let errors = Pipe()
        process.standardOutput = output
        process.standardError = errors
        let inputPipe = input.map { _ in Pipe() }
        process.standardInput = inputPipe ?? FileHandle.nullDevice
        try process.run()
        if let inputPipe, let input {
            inputPipe.fileHandleForWriting.write(input)
            try? inputPipe.fileHandleForWriting.close()
        }
        // Read both pipes before waiting, so a full pipe can't stall the tool.
        let errorOutput = PipeContents()
        let errorHandle = errors.fileHandleForReading
        let group = DispatchGroup()
        group.enter()
        DispatchQueue.global().async {
            errorOutput.set(errorHandle.readDataToEndOfFile())
            group.leave()
        }
        let outputData = output.fileHandleForReading.readDataToEndOfFile()
        group.wait()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else {
            let errorData = errorOutput.get()
            let message = String(decoding: errorData.isEmpty ? outputData : errorData, as: UTF8.self)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let name = URL(fileURLWithPath: executable).lastPathComponent
            throw VMError.runtime("\(name) \(arguments.first ?? "") failed (status \(process.terminationStatus)): \(message)")
        }
        return outputData
    }

    static func plist(_ executable: String, _ arguments: [String]) throws -> [String: Any] {
        let data = try run(executable, arguments)
        guard let value = try PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any] else {
            throw VMError.runtime("\(URL(fileURLWithPath: executable).lastPathComponent) returned no property list.")
        }
        return value
    }

    /// What a reader thread read from a pipe, handed to the waiting thread.
    private final class PipeContents: @unchecked Sendable {
        private let lock = NSLock()
        private var data = Data()

        func set(_ value: Data) {
            lock.lock()
            data = value
            lock.unlock()
        }

        func get() -> Data {
            lock.lock()
            defer { lock.unlock() }
            return data
        }
    }
}
