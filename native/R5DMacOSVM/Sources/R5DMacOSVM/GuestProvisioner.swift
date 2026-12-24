import CommonCrypto
import Darwin
import Foundation
import Security

/// The macOS account setup creates in a VM: an administrator that logs in automatically.
struct GuestAccount: Equatable, Sendable {
    static let defaultName = "otti"
    static let defaultFullName = "Otti"

    var name = GuestAccount.defaultName
    var fullName = GuestAccount.defaultFullName

    /// A short account name as macOS accepts it: a lowercase letter, then lowercase letters, digits, `_`, `-` or `.`.
    static func validate(name: String) throws {
        guard name.range(of: "^[a-z_][a-z0-9_.-]{0,30}$", options: .regularExpression) != nil else {
            throw VMError.usage("The account name must start with a lowercase letter and hold at most 31 lowercase letters, digits, dots, underscores or hyphens.")
        }
        guard !["root", "daemon", "nobody", "guest", "admin", "staff", "wheel"].contains(name) else {
            throw VMError.usage("\(name) is a name macOS reserves.")
        }
    }
}

/// The macOS release installed in a VM, which Setup Assistant's settings name.
struct GuestOSVersion: Equatable, Sendable {
    var product: String
    var build: String

    /// The version in the System volume's SystemVersion.plist, the one macOS reports.
    static func read(systemRoot: URL) -> GuestOSVersion? {
        let url = systemRoot.appendingPathComponent("System/Library/CoreServices/SystemVersion.plist")
        guard let data = try? Data(contentsOf: url),
              let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
              let product = plist["ProductVersion"] as? String, !product.isEmpty,
              let build = plist["ProductBuildVersion"] as? String, !build.isEmpty else {
            return nil
        }
        return GuestOSVersion(product: product, build: build)
    }
}

/// Writes setup's changes into the macOS Data volume of a stopped VM, mounted on this Mac (GuestDisk), so that the VM
/// starts without Setup Assistant, with an administrator account that logs in automatically and Remote Login on:
///
/// - the account, in the local directory (a PBKDF2-SHA512 password hash, as macOS stores it), in the admin group, with
///   a home folder made from macOS's user template;
/// - Setup Assistant's completion markers and the settings that skip its screens, for the system and the account, and what
///   keeps it from starting again at the account's first login;
/// - logins that open none of the apps and windows that were open before;
/// - automatic login (loginwindow's settings and /etc/kcpassword);
/// - Remote Login: launchd's switch for sshd;
/// - no sleep, screen saver or automatic logout, and updates that are downloaded but not installed by themselves;
/// - the privacy permissions of Terminal, where the worker runs (GuestPrivacy).
///
/// Files this Mac creates on the volume aren't owned by root or the account inside the VM: setup's first commands in
/// the VM give them their owners. Settings files that macOS keeps are rewritten in place, keeping their owners,
/// since launchd and loginwindow may ignore a replaced file. Running it again updates the same account.
struct GuestProvisioner {
    let root: URL
    let systemRoot: URL?
    let account: GuestAccount
    let password: String
    let osVersion: GuestOSVersion

    struct Result {
        var uid: Int
        var home: String
        var createdAccount: Bool
        /// Whether the privacy permissions were written (GuestPrivacy); false when the VM has no privacy database yet.
        var privacy: Bool
    }

    private var fileManager: FileManager { .default }

    func run() throws -> Result {
        // Folders macOS keeps without an execute bit for their owner (root passes anyway in the VM): with this Mac
        // as their owner on the mounted volume, they're searchable only with it, which they get for the run.
        try withSearchable([
            "private/var/db/dslocal/nodes/Default",
            "private/var/db/dslocal/nodes/Default/users",
            "private/var/db/dslocal/nodes/Default/groups",
            "private/var/db/com.apple.xpc.launchd",
            "Library/Application Support/com.apple.TCC",
        ]) {
            try provision()
        }
    }

    private func provision() throws -> Result {
        let nodes = path("private/var/db/dslocal/nodes/Default")
        guard isDirectory(nodes.appendingPathComponent("users")), isDirectory(nodes.appendingPathComponent("groups")) else {
            throw VMError.invalidVM("The VM's macOS has no local user directory yet: it must start once before setup can create its account.")
        }
        let user = try writeAccount(nodes: nodes)
        try addToGroups(nodes: nodes, generatedUID: user.generatedUID)
        try makeHome()
        try skipSetupAssistant()
        try openNothingAgain()
        try enableAutomaticLogin(uid: user.uid)
        try enableRemoteLogin()
        try keepWorking()
        let privacy = try GuestPrivacy(
            database: path("Library/Application Support/com.apple.TCC/TCC.db"),
            client: GuestPrivacy.defaultClient
        ).grant()
        return Result(uid: user.uid, home: homePath, createdAccount: user.created, privacy: privacy)
    }

    /// Runs `body` with the owner's execute bit on each of the folders, in order, that lacks it, and puts their modes
    /// back afterwards, innermost first.
    private func withSearchable<T>(_ folders: [String], _ body: () throws -> T) throws -> T {
        var changed: [(url: URL, mode: mode_t)] = []
        defer {
            for folder in changed.reversed() { _ = chmod(folder.url.path, folder.mode) }
        }
        for folder in folders {
            let url = path(folder)
            var info = stat()
            guard lstat(url.path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR else { continue }
            let mode = info.st_mode & 0o7777
            guard mode & S_IXUSR == 0 else { continue }
            guard chmod(url.path, mode | S_IXUSR) == 0 else { throw posixError("chmod", url) }
            changed.append((url, mode))
        }
        return try body()
    }

    // MARK: Account

    private var homePath: String { "/Users/\(account.name)" }
    private var home: URL { path(String(homePath.dropFirst())) }

    private func writeAccount(nodes: URL) throws -> (uid: Int, generatedUID: String, created: Bool) {
        let users = nodes.appendingPathComponent("users", isDirectory: true)
        let file = users.appendingPathComponent("\(account.name).plist")
        let existing = fileManager.fileExists(atPath: file.path)
        var record = existing ? try readPlist(file) : [:]
        let generatedUID = (record["generateduid"] as? [String])?.first ?? UUID().uuidString.uppercased()
        let uid = try (record["uid"] as? [String]).flatMap { $0.first.flatMap(Int.init) } ?? freeUID(users: users)
        record["name"] = [account.name]
        record["realname"] = [account.fullName]
        record["uid"] = [String(uid)]
        record["gid"] = ["20"]
        record["home"] = [homePath]
        record["shell"] = ["/bin/zsh"]
        record["generateduid"] = [generatedUID]
        record["passwd"] = ["********"]
        record["authentication_authority"] = [";ShadowHash;HASHLIST:<SALTED-SHA512-PBKDF2>"]
        record["ShadowHashData"] = [try shadowHashData()]
        for attribute in ["hint", "jpegphoto", "passwd", "picture", "realname", "UserCertificate"] {
            record["_writers_\(attribute)"] = [account.name]
        }
        try writePlist(record, to: file, mode: 0o600)
        return (uid, generatedUID, !existing)
    }

    /// The first user ID from 501 that no account in the directory has.
    private func freeUID(users: URL) throws -> Int {
        var taken = Set<Int>()
        for file in try fileManager.contentsOfDirectory(at: users, includingPropertiesForKeys: nil) where file.pathExtension == "plist" {
            if let value = (try? readPlist(file))?["uid"] as? [String], let uid = value.first.flatMap(Int.init) {
                taken.insert(uid)
            }
        }
        var uid = 501
        while taken.contains(uid) { uid += 1 }
        return uid
    }

    private func addToGroups(nodes: URL, generatedUID: String) throws {
        for group in ["admin", "staff"] {
            let file = nodes.appendingPathComponent("groups/\(group).plist")
            guard fileManager.fileExists(atPath: file.path) else {
                throw VMError.invalidVM("The VM's local directory has no \(group) group.")
            }
            var record = try readPlist(file)
            var users = record["users"] as? [String] ?? []
            if !users.contains(account.name) { users.append(account.name) }
            record["users"] = users
            var members = record["groupmembers"] as? [String] ?? []
            if !members.contains(generatedUID) { members.append(generatedUID) }
            record["groupmembers"] = members
            try writePlist(record, to: file, mode: nil)
        }
    }

    /// The salted PBKDF2-SHA512 hash macOS checks passwords against, as the record's ShadowHashData holds it.
    private func shadowHashData() throws -> Data {
        let iterations = 50_000
        var salt = Data(count: 32)
        let saltStatus = salt.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, 32, $0.baseAddress!) }
        guard saltStatus == errSecSuccess else { throw VMError.runtime("Could not generate a password salt.") }
        var entropy = [UInt8](repeating: 0, count: 128)
        let passwordBytes = Array(password.utf8)
        let status = passwordBytes.withUnsafeBufferPointer { passwordBuffer in
            salt.withUnsafeBytes { saltBuffer in
                passwordBuffer.baseAddress!.withMemoryRebound(to: CChar.self, capacity: passwordBytes.count) { passwordPointer in
                    CCKeyDerivationPBKDF(
                        CCPBKDFAlgorithm(kCCPBKDF2),
                        passwordPointer,
                        passwordBytes.count,
                        saltBuffer.bindMemory(to: UInt8.self).baseAddress,
                        salt.count,
                        CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA512),
                        UInt32(iterations),
                        &entropy,
                        entropy.count
                    )
                }
            }
        }
        guard status == kCCSuccess else { throw VMError.runtime("Could not hash the account's password (\(status)).") }
        let hash: [String: Any] = [
            "SALTED-SHA512-PBKDF2": ["entropy": Data(entropy), "iterations": iterations, "salt": salt],
        ]
        return try PropertyListSerialization.data(fromPropertyList: hash, format: .binary, options: 0)
    }

    // MARK: Home folder

    /// The account's home folder, made from macOS's user template as at a first login when it doesn't exist, with the
    /// folders setup writes settings into.
    private func makeHome() throws {
        if !fileManager.fileExists(atPath: home.path) {
            try createDirectory(home, mode: 0o750)
            if let systemRoot {
                for template in ["Non_localized", "English.lproj"] {
                    try merge(
                        from: systemRoot.appendingPathComponent("System/Library/User Template/\(template)", isDirectory: true),
                        into: home
                    )
                }
            }
        }
        for folder in ["Desktop", "Documents", "Downloads", "Library/Preferences/ByHost"] {
            try createDirectory(home.appendingPathComponent(folder, isDirectory: true), mode: 0o700)
        }
    }

    /// Copies what `source` holds into `destination`, merging folders and keeping what is there. A template the
    /// System volume doesn't let this Mac read is left out: the folders setup needs are made anyway.
    private func merge(from source: URL, into destination: URL) throws {
        guard let items = try? fileManager.contentsOfDirectory(atPath: source.path) else { return }
        for item in items {
            let from = source.appendingPathComponent(item)
            let to = destination.appendingPathComponent(item)
            if isDirectory(from), isDirectory(to) {
                try merge(from: from, into: to)
            } else if !fileManager.fileExists(atPath: to.path) {
                try fileManager.copyItem(at: from, to: to)
            }
        }
    }

    // MARK: Setup Assistant

    /// The screens Setup Assistant and the first login's assistant show, marked as seen. Keys a macOS release doesn't
    /// know are ignored.
    static let setupAssistantSeenKeys = [
        "DidSeeAccessibility", "DidSeeActivationLock", "DidSeeAppearanceSetup", "DidSeeApplePaySetup", "DidSeeAppStore",
        "DidSeeAvatarSetup", "DidSeeCloudSetup", "DidSeeIntelligence", "DidSeeLockdownMode", "DidSeePrivacy",
        "DidSeeScreenTime", "DidSeeSiriSetup", "DidSeeSyncSetup", "DidSeeSyncSetup2", "DidSeeTermsOfAddress",
        "DidSeeTouchIDSetup", "DidSeeTrueToneSetup", "DidSeeiCloudLoginForStorageServices",
    ]

    func setupAssistantSettings() -> [String: Any] {
        var settings: [String: Any] = [
            "GestureMovieSeen": "none",
            "LastSeenBuddyBuildVersion": osVersion.build,
            "SkipFirstLoginOptimization": true,
            "selectedFDEEscrowType": "DeclinedFDE",
            // Without the account's initial setup on record, the first login's assistant runs it (launch reason 13):
            // Apple Account, Analytics, FileVault, updates, appearance and a welcome.
            "InitialAccountSetupDate": Date(),
            "InitialSetupBuildVersion": osVersion.build,
            "InitialSetupProductVersion": osVersion.product,
            "LastPreLoginTasksPerformedBuild": osVersion.build,
            "LastPreLoginTasksPerformedVersion": osVersion.product,
            "MiniBuddyLaunchReason": 0,
        ]
        for key in Self.setupAssistantSeenKeys { settings[key] = true }
        for key in ["LastSeenAgeRangeSelectionProductVersion", "LastSeenCloudProductVersion", "LastSeenDiagnosticsProductVersion",
                    "LastSeenGlassTintUpsellProductVersion", "LastSeenSiriProductVersion"] {
            settings[key] = osVersion.product
        }
        return settings
    }

    private func skipSetupAssistant() throws {
        for marker in ["private/var/db/.AppleSetupDone", "private/var/db/.AppleDiagnosticsSetupDone"] {
            try writeData(Data(), to: path(marker), mode: 0o644, onlyIfMissing: true)
        }
        let settings = setupAssistantSettings()
        try updatePlist(path("Library/Preferences/com.apple.SetupAssistant.plist"), mode: 0o644) { $0.merge(settings) { _, new in new } }
        try updatePlist(home.appendingPathComponent("Library/Preferences/com.apple.SetupAssistant.plist"), mode: 0o600) {
            $0.merge(settings) { _, new in new }
        }
        // At a new account's first login, and at its first login to a new macOS, macOS starts Setup Assistant again in
        // the account's session, whatever the settings say, unless the home folder holds this file.
        try writeData(Data(), to: home.appendingPathComponent(".skipbuddy"), mode: 0o644, onlyIfMissing: true)
    }

    // MARK: What a login opens

    /// A login opens the worker's window and nothing else: not the apps that were open at the last shutdown, which
    /// macOS otherwise notes when it begins to shut down, nor Terminal's earlier windows.
    private func openNothingAgain() throws {
        try updatePlist(home.appendingPathComponent("Library/Preferences/com.apple.loginwindow.plist"), mode: 0o600) {
            // The choice "Reopen windows when logging in", and the list of apps itself.
            $0["TALLogoutSavesState"] = false
            $0["TALBlockSavingAndLaunch"] = true
        }
        try updatePlist(home.appendingPathComponent("Library/Preferences/com.apple.Terminal.plist"), mode: 0o600) {
            $0["ApplePersistenceIgnoreState"] = true
        }
    }

    // MARK: Automatic login

    private func enableAutomaticLogin(uid: Int) throws {
        try updatePlist(path("Library/Preferences/com.apple.loginwindow.plist"), mode: 0o644) { settings in
            var accountInfo = settings["AccountInfo"] as? [String: Any] ?? [:]
            // A pending first login makes loginwindow run Setup Assistant again, whatever the markers say.
            accountInfo.removeValue(forKey: "FirstLogins")
            settings["AccountInfo"] = accountInfo
            settings["autoLoginUser"] = account.name
            settings["autoLoginUserUID"] = uid
            settings["GuestEnabled"] = false
            settings["lastUserName"] = account.name
            settings["SHOWFULLNAME"] = false
        }
        try writeData(Self.kcpassword(password), to: path("private/etc/kcpassword"), mode: 0o600)
    }

    /// /etc/kcpassword, from which loginwindow reads the password of the account it logs in automatically: the
    /// password and at least one NUL, padded with NULs to a multiple of 12 bytes, XORed with Apple's key. (Padding
    /// after the XOR instead yields a password with trailing garbage, which logs in but can't unlock the login
    /// keychain.)
    static func kcpassword(_ password: String) -> Data {
        let key: [UInt8] = [0x7D, 0x89, 0x52, 0x23, 0xD2, 0xBC, 0xDD, 0xEA, 0xA3, 0xB9, 0x1F]
        var bytes = Array(password.utf8)
        bytes.append(contentsOf: [UInt8](repeating: 0, count: 12 - bytes.count % 12))
        return Data(bytes.enumerated().map { $0.element ^ key[$0.offset % key.count] })
    }

    // MARK: Remote Login

    /// Switches on launchd's sshd, as System Settings' Remote Login does. Setup then makes it key-only.
    private func enableRemoteLogin() throws {
        let folder = path("private/var/db/com.apple.xpc.launchd")
        try createDirectory(folder, mode: 0o755)
        try updatePlist(folder.appendingPathComponent("disabled.plist"), mode: 0o644, format: .xml) { $0["com.openssh.sshd"] = false }
        try writeData(Data(), to: folder.appendingPathComponent("disabled.migrated"), mode: 0o644, onlyIfMissing: true)
    }

    // MARK: Sleep, lock and updates

    /// Nothing macOS does by itself gets in the way of agents: no sleep, screen lock, logout, update or question.
    private func keepWorking() throws {
        try updatePlist(path("Library/Preferences/com.apple.PowerManagement.plist"), mode: 0o644) { settings in
            var ac = settings["AC Power"] as? [String: Any] ?? [:]
            ac["System Sleep Timer"] = 0
            ac["Display Sleep Timer"] = 0
            ac["Disk Sleep Timer"] = 0
            settings["AC Power"] = ac
        }
        try updatePlist(path("Library/Preferences/.GlobalPreferences.plist"), mode: 0o644) {
            $0["com.apple.autologout.AutoLogOutDelay"] = 0
        }
        // Updates are downloaded, but not installed by themselves: that would restart macOS under its agents.
        try updatePlist(path("Library/Preferences/com.apple.SoftwareUpdate.plist"), mode: 0o644) {
            $0["AutomaticDownload"] = true
            $0["AutomaticallyInstallMacOSUpdates"] = false
        }
        // Analytics: nothing shared with Apple or app developers.
        try updatePlist(path("Library/Application Support/CrashReporter/DiagnosticMessagesHistory.plist"), mode: 0o644) { settings in
            settings["AutoSubmit"] = false
            settings["ThirdPartyDataSubmit"] = false
        }
        try updatePlist(home.appendingPathComponent("Library/Preferences/com.apple.screensaver.plist"), mode: 0o600) { settings in
            settings["askForPassword"] = 0
            settings["askForPasswordDelay"] = 0
            settings["idleTime"] = 0
        }
        // Full keyboard access: Tab reaches every control, which helps the KVM answer dialogs.
        try updatePlist(home.appendingPathComponent("Library/Preferences/.GlobalPreferences.plist"), mode: 0o600) {
            $0["AppleKeyboardUIMode"] = 3
        }
    }

    // MARK: Files

    private func path(_ relative: String) -> URL {
        relative.split(separator: "/").reduce(root) { $0.appendingPathComponent(String($1)) }
    }

    private func isDirectory(_ url: URL) -> Bool {
        var info = stat()
        return lstat(url.path, &info) == 0 && info.st_mode & S_IFMT == S_IFDIR
    }

    private func createDirectory(_ url: URL, mode: mode_t) throws {
        if !fileManager.fileExists(atPath: url.path) {
            try fileManager.createDirectory(at: url, withIntermediateDirectories: true)
            guard chmod(url.path, mode) == 0 else { throw posixError("chmod", url) }
        }
    }

    private func readPlist(_ url: URL) throws -> [String: Any] {
        let data = try Data(contentsOf: url)
        guard let value = try PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any] else {
            throw VMError.invalidVM("\(url.path) is not a settings file.")
        }
        return value
    }

    /// Reads a settings file (an empty one when it doesn't exist), changes it and writes it back in place.
    private func updatePlist(
        _ url: URL,
        mode: mode_t,
        format: PropertyListSerialization.PropertyListFormat = .binary,
        _ change: (inout [String: Any]) -> Void
    ) throws {
        var value = fileManager.fileExists(atPath: url.path) ? try readPlist(url) : [:]
        change(&value)
        let data = try PropertyListSerialization.data(fromPropertyList: value, format: format, options: 0)
        try writeData(data, to: url, mode: fileManager.fileExists(atPath: url.path) ? nil : mode)
    }

    private func writePlist(_ value: [String: Any], to url: URL, mode: mode_t?) throws {
        let data = try PropertyListSerialization.data(fromPropertyList: value, format: .binary, options: 0)
        try writeData(data, to: url, mode: mode)
    }

    /// Writes `data` to `url`: an existing file in place (keeping its inode, owner and mode unless `mode` is given), a
    /// new one with `mode`.
    private func writeData(_ data: Data, to url: URL, mode: mode_t?, onlyIfMissing: Bool = false) throws {
        try createDirectory(url.deletingLastPathComponent(), mode: 0o755)
        var info = stat()
        let exists = lstat(url.path, &info) == 0
        if exists, onlyIfMissing { return }
        if exists, info.st_mode & S_IFMT != S_IFREG {
            throw VMError.invalidVM("\(url.path) is not a regular file.")
        }
        if exists, info.st_mode & S_IWUSR == 0, chmod(url.path, (info.st_mode & 0o7777) | S_IWUSR) != 0 {
            throw posixError("chmod", url)
        }
        let descriptor = exists
            ? open(url.path, O_WRONLY | O_TRUNC | O_NOFOLLOW | O_CLOEXEC)
            : open(url.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, mode ?? 0o644)
        guard descriptor >= 0 else { throw posixError("open", url) }
        defer { close(descriptor) }
        try data.withUnsafeBytes { buffer in
            var offset = 0
            while offset < buffer.count {
                let written = Darwin.write(descriptor, buffer.baseAddress! + offset, buffer.count - offset)
                guard written > 0 else { throw posixError("write", url) }
                offset += written
            }
        }
        guard fsync(descriptor) == 0 else { throw posixError("fsync", url) }
        let finalMode = mode ?? (exists ? info.st_mode & 0o7777 : 0o644)
        guard fchmod(descriptor, finalMode) == 0 else { throw posixError("chmod", url) }
    }

    private func posixError(_ operation: String, _ url: URL) -> VMError {
        VMError.runtime("Could not \(operation) \(url.path) in the VM's disk: \(String(cString: strerror(errno))).")
    }
}
