import Darwin
import Foundation
import Virtualization

enum VMConfigurationFactory {
    static let defaultCPUCount = 4
    static let defaultMemoryBytes: UInt64 = 8 * 1024 * 1024 * 1024
    static let defaultDiskBytes: UInt64 = 128 * 1024 * 1024 * 1024

    static func defaultResources(requirements: VZMacOSConfigurationRequirements) -> (cpuCount: Int, memoryBytes: UInt64, memoryWarning: String?) {
        let cpuCount = min(
            VZVirtualMachineConfiguration.maximumAllowedCPUCount,
            max(requirements.minimumSupportedCPUCount, defaultCPUCount)
        )
        let hostMemory = ProcessInfo.processInfo.physicalMemory
        let preferredMemory = min(hostMemory / 2, defaultMemoryBytes)
        let memoryBytes = max(requirements.minimumSupportedMemorySize, preferredMemory)
        let warning: String? = requirements.minimumSupportedMemorySize > hostMemory / 2
            ? "This macOS image requires more than half of the host's physical memory. Host performance may be affected."
            : nil
        return (cpuCount, memoryBytes, warning)
    }

    struct NewPlatform {
        let platform: VZMacPlatformConfiguration
        let hardwareModel: VZMacHardwareModel
        let machineIdentifier: VZMacMachineIdentifier
    }

    static func validateResources(cpuCount: Int, memoryBytes: UInt64, requirements: VZMacOSConfigurationRequirements) throws {
        guard cpuCount >= requirements.minimumSupportedCPUCount else {
            throw VMError.invalidConfiguration(
                "This macOS restore image requires at least \(requirements.minimumSupportedCPUCount) virtual CPUs."
            )
        }
        guard memoryBytes >= requirements.minimumSupportedMemorySize else {
            let gib = Double(requirements.minimumSupportedMemorySize) / 1_073_741_824
            throw VMError.invalidConfiguration(String(format: "This macOS restore image requires at least %.1f GiB of memory.", gib))
        }
        guard cpuCount >= VZVirtualMachineConfiguration.minimumAllowedCPUCount,
              cpuCount <= VZVirtualMachineConfiguration.maximumAllowedCPUCount else {
            throw VMError.invalidConfiguration(
                "CPU count must be between \(VZVirtualMachineConfiguration.minimumAllowedCPUCount) and \(VZVirtualMachineConfiguration.maximumAllowedCPUCount) on this host."
            )
        }
        guard memoryBytes >= VZVirtualMachineConfiguration.minimumAllowedMemorySize,
              memoryBytes <= VZVirtualMachineConfiguration.maximumAllowedMemorySize else {
            throw VMError.invalidConfiguration("Requested memory is outside the range supported by this host.")
        }
    }

    static func makeNewPlatform(
        requirements: VZMacOSConfigurationRequirements,
        bundle: URL,
        paths: VMPaths
    ) throws -> NewPlatform {
        let hardwareModel = requirements.hardwareModel
        guard hardwareModel.isSupported else {
            throw VMError.invalidConfiguration("The restore image's virtual Mac hardware model is not supported by this host.")
        }
        let machineIdentifier = VZMacMachineIdentifier()
        let auxiliaryStorage = try VZMacAuxiliaryStorage(
            creatingStorageAt: paths.auxiliaryStorage(forBundle: bundle),
            hardwareModel: hardwareModel
        )
        try AtomicFile.write(
            hardwareModel.dataRepresentation,
            to: paths.hardwareModel(forBundle: bundle),
            permissions: 0o600
        )
        try AtomicFile.write(
            machineIdentifier.dataRepresentation,
            to: paths.machineIdentifier(forBundle: bundle),
            permissions: 0o600
        )
        let platform = VZMacPlatformConfiguration()
        platform.hardwareModel = hardwareModel
        platform.machineIdentifier = machineIdentifier
        platform.auxiliaryStorage = auxiliaryStorage
        return NewPlatform(platform: platform, hardwareModel: hardwareModel, machineIdentifier: machineIdentifier)
    }

    static func loadPlatform(bundle: URL, paths: VMPaths) throws -> VZMacPlatformConfiguration {
        let hardwareData = try Data(contentsOf: paths.hardwareModel(forBundle: bundle))
        guard let hardwareModel = VZMacHardwareModel(dataRepresentation: hardwareData), hardwareModel.isSupported else {
            throw VMError.invalidVM("The VM hardware model is invalid or unsupported on this Mac.")
        }
        let identifierData = try Data(contentsOf: paths.machineIdentifier(forBundle: bundle))
        guard let identifier = VZMacMachineIdentifier(dataRepresentation: identifierData) else {
            throw VMError.invalidVM("The VM machine identifier is invalid.")
        }
        let auxiliaryURL = paths.auxiliaryStorage(forBundle: bundle)
        guard FileManager.default.fileExists(atPath: auxiliaryURL.path) else {
            throw VMError.invalidVM("The VM auxiliary storage is missing.")
        }
        let platform = VZMacPlatformConfiguration()
        platform.hardwareModel = hardwareModel
        platform.machineIdentifier = identifier
        platform.auxiliaryStorage = VZMacAuxiliaryStorage(contentsOf: auxiliaryURL)
        return platform
    }

    /// The configuration of a VM. `screenSocket`: with the virtio socket through which its programs use its own screen
    /// (ScreenSocket).
    static func configuration(
        manifest: VMManifest,
        platform: VZMacPlatformConfiguration,
        bundle: URL,
        paths: VMPaths,
        screenSocket: Bool = false
    ) throws -> VZVirtualMachineConfiguration {
        let configuration = VZVirtualMachineConfiguration()
        configuration.platform = platform
        configuration.bootLoader = VZMacOSBootLoader()
        configuration.cpuCount = manifest.cpuCount
        configuration.memorySize = manifest.memoryBytes
        configuration.storageDevices = [try blockDevice(at: paths.disk(forBundle: bundle))]
        configuration.networkDevices = [try networkDevice(macAddress: manifest.macAddress)]
        configuration.graphicsDevices = [graphicsDevice()]
        configuration.keyboards = [VZMacKeyboardConfiguration(), VZUSBKeyboardConfiguration()]
        configuration.pointingDevices = [VZMacTrackpadConfiguration(), VZUSBScreenCoordinatePointingDeviceConfiguration()]

        let shareURL = paths.sharedDirectory(forBundle: bundle)
        guard FileManager.default.fileExists(atPath: shareURL.path) else {
            throw VMError.invalidVM("The VM bootstrap share is missing at \(shareURL.path).")
        }
        let share = VZSharedDirectory(url: shareURL, readOnly: true)
        let fileSystem = VZVirtioFileSystemDeviceConfiguration(tag: VZVirtioFileSystemDeviceConfiguration.macOSGuestAutomountTag)
        fileSystem.share = VZSingleDirectoryShare(directory: share)
        configuration.directorySharingDevices = [fileSystem]
        if screenSocket { configuration.socketDevices = [VZVirtioSocketDeviceConfiguration()] }

        do {
            try configuration.validate()
        } catch {
            throw VMError.invalidConfiguration("Virtual machine configuration is invalid: \(error.localizedDescription)")
        }
        return configuration
    }

    static func createSparseRAWDisk(at url: URL, size: UInt64) throws {
        guard size >= 32 * 1024 * 1024 * 1024 else {
            throw VMError.invalidConfiguration("The VM disk must be at least 32 GiB.")
        }
        let descriptor = open(url.path, O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC, S_IRUSR | S_IWUSR)
        guard descriptor >= 0 else {
            throw VMError.runtime("Could not create VM disk: \(String(cString: strerror(errno))).")
        }
        defer { close(descriptor) }
        guard size <= UInt64(Int64.max), ftruncate(descriptor, off_t(size)) == 0 else {
            throw VMError.runtime("Could not size VM disk: \(String(cString: strerror(errno))).")
        }
    }

    private static func blockDevice(at url: URL) throws -> VZVirtioBlockDeviceConfiguration {
        let attachment = try VZDiskImageStorageDeviceAttachment(url: url, readOnly: false)
        return VZVirtioBlockDeviceConfiguration(attachment: attachment)
    }

    /// A new MAC address for a VM's network device, which the VM's manifest keeps from then on.
    static func newMACAddress() -> String {
        VZMACAddress.randomLocallyAdministered().string
    }

    /// The VM's network device, with the MAC address its manifest keeps. A device without an address gets a new random
    /// one at every start, and Virtualization refuses to restore a state saved with another address ("invalid argument").
    private static func networkDevice(macAddress: String?) throws -> VZVirtioNetworkDeviceConfiguration {
        guard let macAddress else {
            throw VMError.invalidVM("The VM's manifest has no MAC address for its network device.")
        }
        guard let address = VZMACAddress(string: macAddress) else {
            throw VMError.invalidVM("The MAC address in the VM's manifest, \(macAddress), is invalid.")
        }
        let device = VZVirtioNetworkDeviceConfiguration()
        device.macAddress = address
        device.attachment = VZNATNetworkDeviceAttachment()
        return device
    }

    private static func graphicsDevice() -> VZMacGraphicsDeviceConfiguration {
        let display = VZMacGraphicsDisplayConfiguration(
            widthInPixels: 1920,
            heightInPixels: 1200,
            pixelsPerInch: 144
        )
        let device = VZMacGraphicsDeviceConfiguration()
        device.displays = [display]
        return device
    }
}
