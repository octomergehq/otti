import Foundation
import Security

/// The password of the account in a VM, which the host CLI's `setup` keeps in this Mac's login keychain, and which the
/// window types for programs in the VM that ask for it (the KVM's `password` event).
struct AccountPassword: Sendable {
    /// The keychain service of these passwords, as the CLI names it.
    private static let service = "dev.octomerge.macos-vm"
    /// How long reading one may take. `security` waits when macOS asks the person at this Mac something.
    private static let timeLimit: TimeInterval = 10
    /// What `security` exits with when there is no such item.
    private static let notFound: Int32 = 44

    let bundle: URL

    /// Whether setup made the VM, and so gave its account a password this Mac keeps.
    var exists: Bool { item != nil }

    private var item: String? {
        AutomatedSetup.read(bundle: bundle)?.keychainAccount.flatMap { UUID(uuidString: $0) == nil ? nil : $0 }
    }

    /// Reads the password, without macOS asking anyone: `security`, which the CLI had store it, may read it.
    func read() async throws -> String {
        guard let item else {
            throw KVMRefusal(.noPassword, "The VM's window has no password for this VM: only a VM that setup made has one.")
        }
        guard Self.keychainIsUnlocked else { throw Self.locked }
        return try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async { continuation.resume(with: Result { try Self.read(item) }) }
        }
    }

    private static let locked = KVMRefusal(.keychainLocked, "The Mac's login keychain, which keeps the password of the VM's account, is locked.")

    private static func read(_ item: String) throws -> String {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/security")
        process.arguments = ["find-generic-password", "-s", service, "-a", item, "-w"]
        let output = Pipe()
        process.standardOutput = output
        process.standardInput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run()
        let pid = process.processIdentifier
        let limit = DispatchWorkItem { kill(pid, SIGKILL) }
        DispatchQueue.global().asyncAfter(deadline: .now() + timeLimit, execute: limit)
        defer { limit.cancel() }
        let written = (try? output.fileHandleForReading.readToEnd()) ?? Data()
        process.waitUntilExit()
        if process.terminationReason == .exit, process.terminationStatus == notFound {
            throw KVMRefusal(.noPassword, "The Mac's login keychain has no password for this VM's account.")
        }
        let password = String(decoding: written, as: UTF8.self).trimmingCharacters(in: .newlines)
        guard process.terminationReason == .exit, process.terminationStatus == 0, !password.isEmpty else { throw locked }
        return password
    }

    /// Whether the login keychain is unlocked. macOS would ask the person at the Mac to unlock it otherwise, on a screen
    /// that nobody may be looking at.
    private static var keychainIsUnlocked: Bool {
        var keychain: SecKeychain?
        var status: SecKeychainStatus = 0
        guard SecKeychainCopyDefault(&keychain) == errSecSuccess, SecKeychainGetStatus(keychain, &status) == errSecSuccess else { return false }
        return status & kSecUnlockStateStatus != 0
    }
}
