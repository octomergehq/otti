import Darwin
import Foundation

@main
enum R5DMacOSVMMain {
    static func main() {
        let arguments = Array(CommandLine.arguments.dropFirst())
        let json = arguments.contains("--json")

        do {
            let options = try CLIParser.parse(arguments)
            if case .help = options.command {
                print(CLIParser.help())
                return
            }

            switch RuntimeLaunchPlan.mode(for: options.command) {
            case .synchronousApplication:
                let exitCode = MainActor.assumeIsolated {
                    runApplication(options: options)
                }
                exit(exitCode)
            case .asynchronousCommand:
                Task { @MainActor in
                    let exitCode = await runCommand(options: options)
                    exit(exitCode)
                }
                dispatchMain()
            }
        } catch {
            let vmError = asVMError(error)
            ProgressReporter.writeError(vmError, json: json)
            exit(vmError.code == "usage" ? 2 : 1)
        }
    }

    @MainActor
    private static func runApplication(options: CLIOptions) -> Int32 {
        let reporter = ProgressReporter(json: options.json)
        do {
            guard case .run(let name) = options.command else {
                throw VMError.runtime("Only a VM run command may enter the AppKit application loop.")
            }
            let paths = try makePaths(options: options)
            let manager = VMManager(paths: paths, reporter: reporter)
            try manager.run(name: name)
        } catch {
            reporter.finish()
            let vmError = asVMError(error)
            ProgressReporter.writeError(vmError, json: options.json)
            return vmError.code == "usage" ? 2 : 1
        }
    }

    @MainActor
    private static func runCommand(options: CLIOptions) async -> Int32 {
        let reporter = ProgressReporter(json: options.json)
        do {
            let paths = try makePaths(options: options)
            let manager = VMManager(paths: paths, reporter: reporter)
            switch options.command {
            case .doctor:
                try await manager.doctor()
            case .create(let create):
                try await manager.create(create)
                if create.start {
                    reporter.finish()
                    try replaceWithApplicationRunner(
                        arguments: RuntimeLaunchPlan.runnerArguments(
                            name: create.name,
                            json: options.json,
                            stateRoot: options.stateRoot
                        )
                    )
                }
            case .run:
                throw VMError.runtime("A VM run command must use the synchronous AppKit entry point.")
            case .status(let name):
                try manager.status(name: name)
            case .stop(let name, let force):
                try manager.stop(name: name, force: force)
            case .deleteCheck(let name):
                try manager.deleteCheck(name: name)
            case .delete(let name, let confirmed, let purge):
                try manager.delete(name: name, confirmed: confirmed, purge: purge)
            case .list:
                try manager.list()
            case .cachePrune:
                try manager.cachePrune()
            case .help:
                break
            }
            reporter.finish()
            return EXIT_SUCCESS
        } catch {
            reporter.finish()
            let vmError = asVMError(error)
            ProgressReporter.writeError(vmError, json: options.json)
            return vmError.code == "usage" ? 2 : 1
        }
    }

    private static func makePaths(options: CLIOptions) throws -> VMPaths {
        if let root = options.stateRoot {
            return VMPaths(stateRoot: root)
        }
        return try VMPaths.defaults()
    }

    private static func replaceWithApplicationRunner(arguments: [String]) throws -> Never {
        guard let executable = Bundle.main.executableURL?.standardizedFileURL else {
            throw VMError.runtime("Could not locate the native VM runner executable.")
        }
        let values = [executable.path] + arguments
        var pointers: [UnsafeMutablePointer<CChar>?] = values.map { strdup($0) }
        guard pointers.allSatisfy({ $0 != nil }) else {
            freeArguments(pointers)
            throw VMError.runtime("Could not prepare the native VM runner process arguments.")
        }
        pointers.append(nil)
        defer { freeArguments(pointers) }

        execv(executable.path, &pointers)
        throw VMError.runtime("Could not launch the installed VM: \(String(cString: strerror(errno))).")
    }

    private static func freeArguments(_ pointers: [UnsafeMutablePointer<CChar>?]) {
        for case let pointer? in pointers {
            free(UnsafeMutableRawPointer(pointer))
        }
    }
}
