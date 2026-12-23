import Foundation

struct VMManifest: Codable, Equatable, Sendable {
    static let currentSchemaVersion = 1

    enum InstallState: String, Codable, Sendable {
        case installing
        case installed
        case failed
    }

    struct RestoreImage: Codable, Equatable, Sendable {
        var version: String
        var build: String
        var sourceURL: String?
    }

    var schemaVersion: Int
    var name: String
    var workerLabel: String
    var createdAt: Date
    var updatedAt: Date
    var cpuCount: Int
    var memoryBytes: UInt64
    var diskBytes: UInt64
    var installState: InstallState
    var restoreImage: RestoreImage
    /// The MAC address of the VM's network device, the same at every start: Virtualization restores a saved state only
    /// into the configuration it was saved from. A VM made by a version that didn't keep one gets it at its next start.
    var macAddress: String?

    init(
        name: String,
        workerLabel: String,
        cpuCount: Int,
        memoryBytes: UInt64,
        diskBytes: UInt64,
        installState: InstallState,
        restoreImage: RestoreImage,
        macAddress: String?,
        now: Date = Date()
    ) {
        schemaVersion = Self.currentSchemaVersion
        self.name = name
        self.workerLabel = workerLabel
        createdAt = now
        updatedAt = now
        self.cpuCount = cpuCount
        self.memoryBytes = memoryBytes
        self.diskBytes = diskBytes
        self.installState = installState
        self.restoreImage = restoreImage
        self.macAddress = macAddress
    }

    static func load(from url: URL) throws -> VMManifest {
        let data = try Data(contentsOf: url)
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        let manifest = try decoder.decode(VMManifest.self, from: data)
        guard manifest.schemaVersion == currentSchemaVersion else {
            throw VMError.invalidVM(
                "Unsupported VM manifest schema \(manifest.schemaVersion); this runner supports schema \(currentSchemaVersion)."
            )
        }
        return manifest
    }

    func write(to url: URL) throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        let data = try encoder.encode(self) + Data([0x0A])
        try AtomicFile.write(data, to: url, permissions: 0o600)
    }
}
