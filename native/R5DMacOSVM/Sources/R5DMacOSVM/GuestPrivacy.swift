import Foundation
import Security
import SQLite3

/// The privacy permissions (TCC) setup gives the app the VM's worker runs in, written into the system's privacy
/// database on the VM's mounted Data volume before macOS starts, as if a person had switched them on in Privacy &
/// Security: Full Disk Access, Accessibility, Screen & System Audio Recording, Input Monitoring, posting input events,
/// App Management and Developer Tools.
///
/// macOS keeps these rows itself, and they aren't an interface it documents: the host CLI's setup checks in the VM
/// that they took effect, and switches what didn't on in System Settings with the KVM.
struct GuestPrivacy {
    /// Terminal, where the worker's window runs: macOS asks about the app a command runs in.
    static let defaultClient = "com.apple.Terminal"
    static let services = [
        "kTCCServiceSystemPolicyAllFiles",
        "kTCCServiceAccessibility",
        "kTCCServiceScreenCapture",
        "kTCCServiceListenEvent",
        "kTCCServicePostEvent",
        "kTCCServiceSystemPolicyAppBundles",
        "kTCCServiceDeveloperTool",
    ]

    let database: URL
    let client: String

    /// Writes the rows, replacing those the client has. Returns false when the VM has no privacy database yet.
    func grant() throws -> Bool {
        guard FileManager.default.fileExists(atPath: database.path) else { return false }
        let requirement = try Self.designatedRequirement(of: client)
        var handle: OpaquePointer?
        guard sqlite3_open_v2(database.path, &handle, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK, let db = handle else {
            let message = handle.map { String(cString: sqlite3_errmsg($0)) } ?? "unknown error"
            sqlite3_close(handle)
            throw VMError.runtime("Could not open the VM's privacy database: \(message).")
        }
        defer { sqlite3_close(db) }
        sqlite3_busy_timeout(db, 5_000)
        let sql = """
            INSERT OR REPLACE INTO access (service, client, client_type, auth_value, auth_reason, auth_version, csreq,
              policy_id, indirect_object_identifier_type, indirect_object_identifier, indirect_object_code_identity,
              flags, last_modified, pid, pid_version, boot_uuid, last_reminded)
            VALUES (?, ?, 0, 2, 3, 1, ?, NULL, 0, 'UNUSED', NULL, 0, ?, NULL, NULL, 'UNUSED', ?)
            """
        try execute(db, "BEGIN IMMEDIATE")
        do {
            for service in Self.services {
                var statement: OpaquePointer?
                guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK else {
                    throw VMError.runtime("Could not prepare the VM's privacy grants: \(String(cString: sqlite3_errmsg(db))).")
                }
                defer { sqlite3_finalize(statement) }
                let now = Int64(Date().timeIntervalSince1970)
                let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
                sqlite3_bind_text(statement, 1, service, -1, transient)
                sqlite3_bind_text(statement, 2, client, -1, transient)
                _ = requirement.withUnsafeBytes { bytes in
                    sqlite3_bind_blob(statement, 3, bytes.baseAddress, Int32(bytes.count), transient)
                }
                sqlite3_bind_int64(statement, 4, now)
                sqlite3_bind_int64(statement, 5, now)
                guard sqlite3_step(statement) == SQLITE_DONE else {
                    throw VMError.runtime("Could not write the VM's privacy grant \(service): \(String(cString: sqlite3_errmsg(db))).")
                }
            }
            try execute(db, "COMMIT")
        } catch {
            _ = try? execute(db, "ROLLBACK")
            throw error
        }
        return true
    }

    private func execute(_ db: OpaquePointer, _ sql: String) throws {
        guard sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK else {
            throw VMError.runtime("The VM's privacy database refused \(sql): \(String(cString: sqlite3_errmsg(db))).")
        }
    }

    /// The code requirement macOS checks the app against: Apple's own app, by its bundle ID.
    static func designatedRequirement(of bundleID: String) throws -> Data {
        var requirement: SecRequirement?
        let text = "identifier \"\(bundleID)\" and anchor apple"
        guard SecRequirementCreateWithString(text as CFString, [], &requirement) == errSecSuccess, let requirement else {
            throw VMError.runtime("Could not make the code requirement of \(bundleID).")
        }
        var data: CFData?
        guard SecRequirementCopyData(requirement, [], &data) == errSecSuccess, let data else {
            throw VMError.runtime("Could not encode the code requirement of \(bundleID).")
        }
        return data as Data
    }
}
