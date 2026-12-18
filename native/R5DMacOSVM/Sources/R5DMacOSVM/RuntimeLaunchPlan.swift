import Foundation

enum RuntimeLaunchMode: Equatable {
    case asynchronousCommand
    case synchronousApplication
}

enum RuntimeLaunchPlan {
    static func mode(for command: CLICommand) -> RuntimeLaunchMode {
        if case .run = command {
            return .synchronousApplication
        }
        return .asynchronousCommand
    }

    static func runnerArguments(name: String, json: Bool, stateRoot: URL?) -> [String] {
        var arguments = ["start", "--name", name]
        if json {
            arguments.append("--json")
        }
        if let stateRoot {
            arguments.append(contentsOf: ["--state-root", stateRoot.path])
        }
        return arguments
    }
}
