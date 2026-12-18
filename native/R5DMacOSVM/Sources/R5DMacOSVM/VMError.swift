import Foundation

enum VMError: LocalizedError, Equatable {
    case usage(String)
    case unsupportedHost(String)
    case invalidName(String)
    case invalidConfiguration(String)
    case missingVM(String)
    case vmAlreadyExists(String)
    case vmBusy(String)
    case invalidVM(String)
    case download(String)
    case installation(String)
    case runtime(String)

    var errorDescription: String? {
        switch self {
        case .usage(let message), .unsupportedHost(let message), .invalidName(let message),
             .invalidConfiguration(let message), .missingVM(let message), .vmAlreadyExists(let message),
             .vmBusy(let message), .invalidVM(let message), .download(let message),
             .installation(let message), .runtime(let message):
            return message
        }
    }

    var code: String {
        switch self {
        case .usage: "usage"
        case .unsupportedHost: "unsupported_host"
        case .invalidName: "invalid_name"
        case .invalidConfiguration: "invalid_configuration"
        case .missingVM: "vm_not_found"
        case .vmAlreadyExists: "vm_already_exists"
        case .vmBusy: "vm_busy"
        case .invalidVM: "invalid_vm"
        case .download: "download_failed"
        case .installation: "installation_failed"
        case .runtime: "runtime_failed"
        }
    }
}

func asVMError(_ error: Error) -> VMError {
    if let error = error as? VMError {
        return error
    }
    return .runtime(error.localizedDescription)
}
