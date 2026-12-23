import Foundation

enum CLICommand: Equatable {
    case doctor
    case create(CreateOptions)
    case run(name: String)
    case status(name: String)
    case stop(name: String, force: Bool)
    case deleteCheck(name: String)
    case delete(name: String, confirmed: Bool, purge: Bool)
    case provision(ProvisionOptions)
    case list
    case cachePrune
    case help
}

struct CreateOptions: Equatable {
    /// The VM a command without a name uses.
    static let defaultName = "otti-macos"

    var name = CreateOptions.defaultName
    var workerLabel: String?
    var cpuCount: Int?
    var memoryBytes: UInt64?
    var diskBytes: UInt64?
    var ipsw: URL?
    var bootstrapDirectory: URL?
    var keepIPSW = false
    var start = true
}

/// `provision`: the account setup writes into a stopped VM's disk (GuestProvisioner).
struct ProvisionOptions: Equatable {
    var name = CreateOptions.defaultName
    var account = GuestAccount()
}

struct CLIOptions: Equatable {
    var command: CLICommand
    var json: Bool
    var stateRoot: URL?
}

/// The command a person ran, which the app's usage and errors name: the host CLI passes its own name in
/// OTTI_MACOS_VM_COMMAND, and the app run on its own answers as `otti-macos-vm`.
enum HostCommand {
    static let environmentVariable = "OTTI_MACOS_VM_COMMAND"
    static let name: String = {
        guard let value = ProcessInfo.processInfo.environment[environmentVariable],
              value.range(of: "^[a-z][a-z0-9-]{0,62}$", options: .regularExpression) != nil else {
            return "otti-macos-vm"
        }
        return value
    }()
}

enum CLIParser {
    static func help(command: String = HostCommand.name) -> String {
        """
        Usage: \(command) <command> [options]

        Commands:
          doctor
          create [--name <name>] [--worker-label <label>] [--cpus <count>]
                 [--memory-bytes <bytes>] [--disk-bytes <bytes>] [--ipsw <path>]
                 [--bootstrap-dir <path>] [--keep-ipsw] [--no-start]
          run|start [--name <name>]
          status [--name <name>]
          stop [--name <name>] [--force]
          delete-check [--name <name>]
          delete --name <name> --yes [--purge]
          provision [--name <name>] [--account <name>] [--full-name <name>]
                    Writes an administrator account that logs in automatically, with Remote
                    Login on and Setup Assistant done, into a stopped VM's disk. Reads the
                    account's password from standard input.
          list
          cache prune

        Global options:
          --state-root <path>   Override VM storage root (primarily for tests/development).
          --json                Emit newline-delimited JSON events.
          -h, --help            Show this help.
        """
    }

    static func parse(_ arguments: [String]) throws -> CLIOptions {
        var args = arguments
        var json = false
        var stateRoot: URL?

        func removeFlag(_ flag: String) -> Bool {
            if let index = args.firstIndex(of: flag) {
                args.remove(at: index)
                return true
            }
            return false
        }

        func removeValue(_ flag: String) throws -> String? {
            guard let index = args.firstIndex(of: flag) else { return nil }
            guard index + 1 < args.count else { throw VMError.usage("Missing value for \(flag).") }
            let value = args[index + 1]
            args.removeSubrange(index...(index + 1))
            return value
        }

        json = removeFlag("--json")
        if let path = try removeValue("--state-root") {
            stateRoot = URL(fileURLWithPath: path, isDirectory: true)
        }
        if removeFlag("-h") || removeFlag("--help") || args.isEmpty {
            guard args.isEmpty else { throw VMError.usage("--help cannot be combined with a command.") }
            return CLIOptions(command: .help, json: json, stateRoot: stateRoot)
        }

        let commandName = args.removeFirst()
        func name(default defaultName: String = CreateOptions.defaultName) throws -> String {
            try removeValue("--name") ?? defaultName
        }
        let command: CLICommand
        switch commandName {
        case "doctor":
            command = .doctor
        case "create":
            var options = CreateOptions()
            options.name = try name()
            options.workerLabel = try removeValue("--worker-label")
            if let value = try removeValue("--cpus") {
                guard let parsed = Int(value), parsed > 0 else { throw VMError.usage("--cpus must be a positive integer.") }
                options.cpuCount = parsed
            }
            if let value = try removeValue("--memory-bytes") {
                options.memoryBytes = try positiveUInt64(value, flag: "--memory-bytes")
            }
            if let value = try removeValue("--disk-bytes") {
                options.diskBytes = try positiveUInt64(value, flag: "--disk-bytes")
            }
            if let value = try removeValue("--ipsw") {
                options.ipsw = URL(fileURLWithPath: value)
            }
            if let value = try removeValue("--bootstrap-dir") {
                options.bootstrapDirectory = URL(fileURLWithPath: value, isDirectory: true)
            }
            options.keepIPSW = removeFlag("--keep-ipsw")
            options.start = !removeFlag("--no-start")
            command = .create(options)
        case "run", "start": command = .run(name: try name())
        case "status": command = .status(name: try name())
        case "stop": command = .stop(name: try name(), force: removeFlag("--force"))
        case "delete-check": command = .deleteCheck(name: try name())
        case "delete":
            guard let explicitName = try removeValue("--name") else {
                throw VMError.usage("Deleting a VM requires an explicit --name <name>.")
            }
            command = .delete(name: explicitName, confirmed: removeFlag("--yes"), purge: removeFlag("--purge"))
        case "provision":
            var options = ProvisionOptions()
            options.name = try name()
            if let value = try removeValue("--account") { options.account.name = value }
            if let value = try removeValue("--full-name") {
                guard !value.isEmpty, value.count <= 64, value.rangeOfCharacter(from: .controlCharacters) == nil else {
                    throw VMError.usage("--full-name must be 1 to 64 characters without control characters.")
                }
                options.account.fullName = value
            }
            try GuestAccount.validate(name: options.account.name)
            command = .provision(options)
        case "list": command = .list
        case "cache":
            guard args.first == "prune" else { throw VMError.usage("Usage: \(HostCommand.name) cache prune") }
            args.removeFirst()
            command = .cachePrune
        default: throw VMError.usage("Unknown command \(commandName).\n\n\(help())")
        }
        guard args.isEmpty else {
            throw VMError.usage("Unknown or misplaced arguments: \(args.joined(separator: " ")).")
        }
        return CLIOptions(command: command, json: json, stateRoot: stateRoot)
    }

    private static func positiveUInt64(_ value: String, flag: String) throws -> UInt64 {
        guard let parsed = UInt64(value), parsed > 0 else {
            throw VMError.usage("\(flag) must be a positive integer number of bytes.")
        }
        return parsed
    }
}
