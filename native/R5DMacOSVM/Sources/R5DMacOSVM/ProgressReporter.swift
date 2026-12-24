import Foundation
import Darwin

final class ProgressReporter: @unchecked Sendable {
    let json: Bool
    private let lock = NSLock()
    private let output: FileHandle
    private let terminal: Bool
    private var activeTerminalProgress = false
    private var lastProgressKey: ProgressKey?
    private var lastProgressStep: Int?

    private struct ProgressKey: Equatable {
        let vm: String?
        let phase: String?
        let message: String
    }

    init(json: Bool, output: FileHandle = .standardOutput, terminal: Bool? = nil) {
        self.json = json
        self.output = output
        self.terminal = terminal ?? (isatty(STDOUT_FILENO) == 1)
    }

    func emit(
        _ event: String,
        vm: String? = nil,
        phase: String? = nil,
        fraction: Double? = nil,
        message: String? = nil,
        fields: [String: Any] = [:]
    ) {
        lock.lock()
        defer { lock.unlock() }
        if json {
            var value: [String: Any] = ["event": event]
            if let vm { value["vm"] = vm }
            if let phase { value["phase"] = phase }
            if let fraction { value["fraction"] = fraction }
            if let message { value["message"] = message }
            fields.forEach { value[$0.key] = $0.value }
            if let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .withoutEscapingSlashes]) {
                write(data + Data([0x0A]))
            }
        } else if event == "progress", let message {
            writeProgress(vm: vm, phase: phase, fraction: fraction, message: message)
        } else {
            finishProgressLine()
            resetProgressState()
            if let message {
                write("\(message)\n")
            } else if event == "result" {
                writeResult(vm: vm, fields: fields)
            }
        }
    }

    func result(vm: String? = nil, fields: [String: Any] = [:]) {
        emit("result", vm: vm, fields: ["ok": true].merging(fields) { _, new in new })
    }

    func finish() {
        lock.lock()
        defer { lock.unlock() }
        finishProgressLine()
        resetProgressState()
    }

    static func writeError(_ error: VMError, json: Bool) {
        if json {
            let object: [String: Any] = [
                "event": "error",
                "ok": false,
                "code": error.code,
                "message": error.localizedDescription,
            ]
            if let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes]) {
                try? FileHandle.standardError.write(contentsOf: data + Data([0x0A]))
            }
        } else {
            try? FileHandle.standardError.write(contentsOf: Data("\(HostCommand.name): \(error.localizedDescription)\n".utf8))
        }
    }

    private func writeResult(vm: String?, fields: [String: Any]) {
        if let vms = fields["vms"] as? [[String: Any]] {
            guard !vms.isEmpty else {
                write("No managed VMs found.\n")
                return
            }
            let columns = ["NAME", "STATE", "MACOS", "CPUS", "MEMORY", "DISK", "WORKER", "PATH"]
            let rows = [columns] + vms.map { vm in
                [vm["name"], vm["state"], vm["macOS"], vm["cpuCount"], Self.memory(of: vm), Self.disk(of: vm), vm["workerLabel"], vm["path"]]
                    .map { $0.map { String(describing: $0) } ?? "-" }
            }
            let widths = columns.indices.map { column in
                rows.map { $0[column].count }.max() ?? 0
            }
            for row in rows {
                let cells = row.enumerated().map { column, value in
                    column == columns.count - 1
                        ? value
                        : value.padding(toLength: widths[column], withPad: " ", startingAt: 0)
                }
                write(cells.joined(separator: "  ") + "\n")
            }
            return
        }

        // Keep field names recognizable alongside --json, but omit its success
        // envelope. This also covers doctor and lifecycle/cache command results.
        if let vm { write("vm: \(vm)\n") }
        let keys = fields.keys.filter { $0 != "ok" }.sorted()
        for key in keys {
            if let value = fields[key] { write("\(key): \(value)\n") }
        }
        if vm == nil, keys.isEmpty { write("Done.\n") }
    }

    private func writeProgress(vm: String?, phase: String?, fraction: Double?, message: String) {
        let key = ProgressKey(vm: vm, phase: phase, message: message)
        let clampedFraction = fraction.flatMap { $0.isFinite ? min(1, max(0, $0)) : nil }
        let percent = clampedFraction.map { Int(($0 * 100).rounded(.down)) }
        let step = clampedFraction.map { value in
            terminal ? Int((value * 100).rounded(.down)) : Int((value * 20).rounded(.down))
        }

        guard key != lastProgressKey || step != lastProgressStep else { return }
        lastProgressKey = key
        lastProgressStep = step

        let rendered = percent.map { "\(message) \($0)%" } ?? message
        if terminal {
            write("\r\u{001B}[2K\(rendered)")
            activeTerminalProgress = true
            if clampedFraction == 1 {
                write("\n")
                activeTerminalProgress = false
            }
        } else {
            write("\(rendered)\n")
        }
    }

    private func finishProgressLine() {
        if activeTerminalProgress {
            write("\n")
            activeTerminalProgress = false
        }
    }

    private func resetProgressState() {
        lastProgressKey = nil
        lastProgressStep = nil
    }

    /// A VM's memory in the table, such as `8 GB`.
    private static func memory(of vm: [String: Any]) -> String? {
        (vm["memoryBytes"] as? UInt64).map { gigabytes(Double($0)) }
    }

    /// What a VM's folder takes of its disk's size in the table, such as `31.3 GB of 128 GB`.
    private static func disk(of vm: [String: Any]) -> String? {
        guard let used = vm["diskUsedBytes"] as? Int64, let size = vm["diskBytes"] as? UInt64 else { return nil }
        return "\(gigabytes(Double(used))) of \(gigabytes(Double(size)))"
    }

    private static func gigabytes(_ bytes: Double) -> String {
        let value = (bytes / 1_073_741_824 * 10).rounded() / 10
        return value == value.rounded() ? "\(Int(value)) GB" : "\(value) GB"
    }

    private func write(_ value: String) {
        write(Data(value.utf8))
    }

    /// Writes to the command's output, which may have no reader any more: a VM's window outlives the program that
    /// started it, and goes on without one.
    private func write(_ data: Data) {
        try? output.write(contentsOf: data)
    }
}
