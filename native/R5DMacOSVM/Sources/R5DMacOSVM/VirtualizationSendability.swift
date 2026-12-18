@preconcurrency import Virtualization

// Virtualization invokes restore-image completions on an arbitrary queue, but the
// resulting immutable descriptor is safe to transfer to the VM's main queue.
// The framework headers don't yet annotate this Objective-C type for Swift 6.
extension VZMacOSRestoreImage: @retroactive @unchecked Sendable {}
