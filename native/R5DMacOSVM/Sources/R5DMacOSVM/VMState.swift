import Foundation

/// What a VM does now, as `status` and `list` say.
struct VMLiveState: Sendable {
    /// What the VM's window says: `running`, `starting`, `stopping`, `paused`, `waiting for unlock` and others; `busy`
    /// while a command such as create, provision or delete holds the VM; else `saved` or `stopped`.
    var state: String
    /// The process of the VM's window, which said so.
    var pid: Int32?
    /// Whether the window has a KVM.
    var kvm = false

    /// Asks the VM's window, which gets `timeout` seconds to answer: a window that takes the question but doesn't answer
    /// in time runs its VM and is busy with something else.
    static func read(name: String, bundle: URL, paths: VMPaths, timeout: TimeInterval) throws -> VMLiveState {
        if try LockProbe.isAvailable(url: paths.lockFile(for: name)) {
            let saved = FileManager.default.fileExists(atPath: paths.savedState(forBundle: bundle).path)
            return VMLiveState(state: saved ? "saved" : "stopped")
        }
        do {
            let response = try RuntimeControlClient.request(
                socketURL: paths.socketFile(for: name),
                command: "status",
                timeout: timeout
            )
            // A window from before the KVM doesn't say: it has none.
            return VMLiveState(state: response.state ?? "running", pid: response.pid, kvm: response.kvm ?? false)
        } catch is RuntimeControlClient.NoAnswer {
            return VMLiveState(state: "running")
        } catch {
            return VMLiveState(state: "busy")
        }
    }
}

/// What `list` says about a VM.
enum VMListing {
    /// How long a VM's window may take to answer: macOS runs two VMs at a time at most, so a list with both of them
    /// busy still takes less than a second.
    private static let answerTimeout: TimeInterval = 0.4

    static func entry(manifest: VMManifest, bundle: URL, paths: VMPaths) throws -> [String: Any] {
        let live = try VMLiveState.read(name: manifest.name, bundle: bundle, paths: paths, timeout: answerTimeout)
        return entry(manifest: manifest, bundle: bundle, state: live.state, kvm: live.kvm)
    }

    static func entry(manifest: VMManifest, bundle: URL, state: String, kvm: Bool) -> [String: Any] {
        let setup: Any = AutomatedSetup.read(bundle: bundle).map { setup in
            ["account": setup.account, "finished": setup.finished, "server": setup.server] as [String: Any]
        } ?? NSNull()
        return [
            "name": manifest.name,
            "workerLabel": manifest.workerLabel,
            "state": state,
            "path": bundle.path,
            "kvm": kvm,
            "macOS": manifest.restoreImage.version,
            "cpuCount": manifest.cpuCount,
            "memoryBytes": manifest.memoryBytes,
            "diskBytes": manifest.diskBytes,
            "diskUsedBytes": allocatedBytes(in: bundle),
            "createdAt": ISO8601DateFormatter().string(from: manifest.createdAt),
            "setup": setup,
        ]
    }

    /// What a folder's files take on the disk: a VM's disk image is sparse, so its size says little.
    private static func allocatedBytes(in folder: URL) -> Int64 {
        let keys: Set<URLResourceKey> = [.isRegularFileKey, .totalFileAllocatedSizeKey]
        guard let files = FileManager.default.enumerator(at: folder, includingPropertiesForKeys: Array(keys)) else { return 0 }
        var bytes: Int64 = 0
        for case let file as URL in files {
            guard let values = try? file.resourceValues(forKeys: keys), values.isRegularFile == true else { continue }
            bytes += Int64(values.totalFileAllocatedSize ?? 0)
        }
        return bytes
    }
}
