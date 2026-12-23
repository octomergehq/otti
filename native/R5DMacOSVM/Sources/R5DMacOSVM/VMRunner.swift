import AppKit
import Foundation
@preconcurrency import Virtualization

@MainActor
final class VMRunner: NSObject, NSApplicationDelegate, NSWindowDelegate, @preconcurrency VZVirtualMachineDelegate {
    private let name: String
    private let manifest: VMManifest
    private let bundle: URL
    private let paths: VMPaths
    private let reporter: ProgressReporter
    private let lock: VMExclusiveLock
    private let virtualMachine: VZVirtualMachine
    private let saveStateURL: URL
    private var controlServer: RuntimeControlServer?
    /// The VM's KVM (screen, keyboard and pointer for the CLI's `kvm` commands): nil on a macOS without what it needs.
    private var kvm: VMKVM?
    /// The last KVM request: each waits for the one before, so two clients' typing never interleaves.
    private var lastKVMRequest: Task<RuntimeResponse, Never>?
    /// Where the KVM's keyboard and pointing device are in the VM's configuration.
    private let kvmKeyboardIndex: Int?
    private let kvmPointerIndex: Int?
    private var window: NSWindow?
    private var vmView: VZVirtualMachineView?
    private var terminating = false
    private var terminationReplyPending = false

    init(name: String, paths: VMPaths, reporter: ProgressReporter) throws {
        self.name = name
        self.paths = paths
        self.reporter = reporter
        bundle = try paths.bundle(for: name)
        let manifestURL = paths.manifest(forBundle: bundle)
        guard FileManager.default.fileExists(atPath: manifestURL.path) else {
            throw VMError.missingVM("VM \(name) does not exist.")
        }
        manifest = try VMManifest.load(from: manifestURL)
        guard manifest.installState == .installed else {
            throw VMError.invalidVM("VM \(name) has not completed macOS installation.")
        }
        lock = try VMExclusiveLock(url: paths.lockFile(for: name), vmName: name)
        saveStateURL = paths.savedState(forBundle: bundle)
        let platform = try VMConfigurationFactory.loadPlatform(bundle: bundle, paths: paths)
        let configuration = try VMConfigurationFactory.configuration(
            manifest: manifest,
            platform: platform,
            bundle: bundle,
            paths: paths
        )
        do {
            try configuration.validateSaveRestoreSupport()
        } catch {
            throw VMError.invalidConfiguration("This VM configuration does not support saved-state restore: \(error.localizedDescription)")
        }
        virtualMachine = VZVirtualMachine(configuration: configuration)
        // The KVM types on the VM's first keyboard and points with its USB pointing device, which takes points on the
        // screen (the Mac trackpad takes gestures).
        kvmKeyboardIndex = configuration.keyboards.isEmpty ? nil : 0
        kvmPointerIndex = configuration.pointingDevices.firstIndex { $0 is VZUSBScreenCoordinatePointingDeviceConfiguration }
        super.init()
        virtualMachine.delegate = self
    }

    func run() throws -> Never {
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        app.delegate = self
        try startControlServer()
        app.run()
        exit(EXIT_SUCCESS)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        makeWindow()
        NSApplication.shared.activate(ignoringOtherApps: true)
        guard let window, let vmView,
              VMWindowInputFocus.show(window: window, view: vmView) else {
            failAndTerminate(VMError.runtime("Could not focus the VM display for keyboard input."))
            return
        }
        startKVM()
        Task { @MainActor in
            do {
                try await startOrRestore()
            } catch {
                failAndTerminate(error)
            }
        }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard !terminating else { return terminationReplyPending ? .terminateLater : .terminateNow }
        switch virtualMachine.state {
        case .running:
            terminating = true
            terminationReplyPending = true
            Task { @MainActor in await pauseSaveAndTerminate() }
            return .terminateLater
        case .paused:
            terminating = true
            terminationReplyPending = true
            Task { @MainActor in await saveAndTerminate() }
            return .terminateLater
        case .starting, .pausing, .resuming, .saving, .restoring:
            reporter.emit("warning", vm: name, phase: "shutdown", message: "VM is busy; close it again after the current operation finishes.")
            return .terminateCancel
        default:
            cleanup()
            return .terminateNow
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        cleanup()
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        NSApplication.shared.terminate(nil)
        return false
    }

    func windowDidBecomeKey(_ notification: Notification) {
        guard let window, let vmView else { return }
        VMWindowInputFocus.reclaim(window: window, view: vmView)
    }

    func guestDidStop(_ virtualMachine: VZVirtualMachine) {
        reporter.emit("state", vm: name, phase: "runtime", message: "The macOS guest shut down.", fields: ["state": "stopped"])
        try? FileManager.default.removeItem(at: saveStateURL)
        terminating = true
        NSApplication.shared.terminate(nil)
    }

    func virtualMachine(_ virtualMachine: VZVirtualMachine, didStopWithError error: Error) {
        reporter.emit("error", vm: name, phase: "runtime", message: "The VM stopped with an error: \(error.localizedDescription)")
        terminating = true
        NSApplication.shared.terminate(nil)
    }

    private func makeWindow() {
        let frame = NSRect(x: 0, y: 0, width: 1200, height: 780)
        let window = NSWindow(
            contentRect: frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "Otti macOS VM — \(name)"
        window.delegate = self
        window.center()
        let rootView = NSView(frame: frame)
        let banner = VMWindowInputFocus.banner(GuestSetup.instructions(sharedDirectory: paths.sharedDirectory(forBundle: bundle)))
        banner.font = .systemFont(ofSize: 13, weight: .medium)
        banner.alignment = .center
        banner.backgroundColor = .windowBackgroundColor
        banner.drawsBackground = true
        banner.translatesAutoresizingMaskIntoConstraints = false
        let view = VMDisplayView(frame: .zero)
        view.translatesAutoresizingMaskIntoConstraints = false
        view.virtualMachine = virtualMachine
        view.capturesSystemKeys = true
        view.automaticallyReconfiguresDisplay = true
        rootView.addSubview(banner)
        rootView.addSubview(view)
        NSLayoutConstraint.activate([
            banner.leadingAnchor.constraint(equalTo: rootView.leadingAnchor, constant: 12),
            banner.trailingAnchor.constraint(equalTo: rootView.trailingAnchor, constant: -12),
            banner.topAnchor.constraint(equalTo: rootView.topAnchor, constant: 8),
            banner.heightAnchor.constraint(greaterThanOrEqualToConstant: 28),
            view.leadingAnchor.constraint(equalTo: rootView.leadingAnchor),
            view.trailingAnchor.constraint(equalTo: rootView.trailingAnchor),
            view.topAnchor.constraint(equalTo: banner.bottomAnchor, constant: 8),
            view.bottomAnchor.constraint(equalTo: rootView.bottomAnchor),
        ])
        window.contentView = rootView
        self.window = window
        vmView = view
    }

    private func startOrRestore() async throws {
        if FileManager.default.fileExists(atPath: saveStateURL.path) {
            reporter.emit("progress", vm: name, phase: "restore", message: "Restoring saved VM state…")
            do {
                try await virtualMachine.restoreMachineStateFrom(url: saveStateURL)
                try FileManager.default.removeItem(at: saveStateURL)
            } catch {
                try? FileManager.default.removeItem(at: saveStateURL)
                reporter.emit(
                    "warning",
                    vm: name,
                    phase: "restore",
                    message: "Saved state could not be restored; cold-booting the VM. \(error.localizedDescription)"
                )
                try await virtualMachine.start()
                reporter.emit("state", vm: name, phase: "runtime", message: "VM started.", fields: ["state": "running"])
                return
            }
            try await virtualMachine.resume()
            reporter.emit("state", vm: name, phase: "runtime", message: "VM resumed.", fields: ["state": "running"])
            return
        }
        try await virtualMachine.start()
        reporter.emit("state", vm: name, phase: "runtime", message: "VM started.", fields: ["state": "running"])
    }

    private func pauseSaveAndTerminate() async {
        do {
            try await virtualMachine.pause()
            await saveAndTerminate()
        } catch {
            reporter.emit("error", vm: name, phase: "save", message: "Could not pause VM: \(error.localizedDescription)")
            terminating = false
            terminationReplyPending = false
            NSApplication.shared.reply(toApplicationShouldTerminate: false)
        }
    }

    private func saveAndTerminate() async {
        do {
            let temporarySave = saveStateURL.appendingPathExtension("tmp")
            try? FileManager.default.removeItem(at: temporarySave)
            try await virtualMachine.saveMachineStateTo(url: temporarySave)
            if FileManager.default.fileExists(atPath: saveStateURL.path) {
                try FileManager.default.removeItem(at: saveStateURL)
            }
            try FileManager.default.moveItem(at: temporarySave, to: saveStateURL)
            reporter.emit("state", vm: name, phase: "save", message: "VM state saved.", fields: ["state": "saved"])
            cleanup()
            terminationReplyPending = false
            NSApplication.shared.reply(toApplicationShouldTerminate: true)
        } catch {
            reporter.emit("error", vm: name, phase: "save", message: "Could not save VM state: \(error.localizedDescription)")
            terminating = false
            terminationReplyPending = false
            try? await virtualMachine.resume()
            NSApplication.shared.reply(toApplicationShouldTerminate: false)
        }
    }

    private func startControlServer() throws {
        let server = RuntimeControlServer(socketURL: try paths.socketFile(for: name)) { [weak self] request in
            guard let self else { return RuntimeResponse(ok: false, message: "VM runner is exiting.") }
            switch request.command {
            case "status":
                return RuntimeResponse(
                    ok: true,
                    state: Self.stateName(self.virtualMachine.state),
                    pid: getpid(),
                    kvm: self.kvm != nil
                )
            case "kvm":
                return await self.handleKVM(request.kvm)
            case "stop":
                guard self.virtualMachine.canRequestStop else {
                    return RuntimeResponse(ok: false, state: Self.stateName(self.virtualMachine.state), message: "Guest shutdown is not currently available.")
                }
                do {
                    try self.virtualMachine.requestStop()
                    return RuntimeResponse(ok: true, state: Self.stateName(self.virtualMachine.state), accepted: true)
                } catch {
                    return RuntimeResponse(ok: false, message: error.localizedDescription)
                }
            case "force-stop":
                guard self.virtualMachine.canStop else {
                    return RuntimeResponse(ok: false, state: Self.stateName(self.virtualMachine.state), message: "Forced stop is not currently available.")
                }
                self.virtualMachine.stop { error in
                    Task { @MainActor [weak self] in
                        guard let self else { return }
                        if let error {
                            self.reporter.emit("error", vm: self.name, phase: "runtime", message: error.localizedDescription)
                        } else {
                            self.terminating = true
                            NSApplication.shared.terminate(nil)
                        }
                    }
                }
                return RuntimeResponse(ok: true, state: Self.stateName(self.virtualMachine.state), accepted: true)
            default:
                return RuntimeResponse(ok: false, message: "Unknown control command.")
            }
        }
        try server.start()
        controlServer = server
    }

    /// Sets up the VM's KVM on the VM's display view. A macOS without what it needs runs the VM without one.
    private func startKVM() {
        guard let vmView, let kvmKeyboardIndex, let kvmPointerIndex, VMKVM.isAvailable else {
            reporter.emit(
                "warning",
                vm: name,
                phase: "kvm",
                message: "This VM has no KVM: this macOS doesn't let the app drive the VM's screen, keyboard and pointer."
            )
            return
        }
        kvm = VMKVM(virtualMachine: virtualMachine, view: vmView, keyboardIndex: kvmKeyboardIndex, pointerIndex: kvmPointerIndex)
    }

    /// A `kvm` request: its input events, then its screenshot; the answer has the screen's size. Requests run one at a
    /// time, in the order they came.
    private func handleKVM(_ request: KVMRequest?) async -> RuntimeResponse {
        let previous = lastKVMRequest
        let current = Task { @MainActor [weak self] () -> RuntimeResponse in
            _ = await previous?.value
            guard let self else { return RuntimeResponse(ok: false, message: "VM runner is exiting.") }
            return await self.runKVM(request)
        }
        lastKVMRequest = current
        return await current.value
    }

    private func runKVM(_ request: KVMRequest?) async -> RuntimeResponse {
        let state = Self.stateName(virtualMachine.state)
        guard let kvm else {
            return RuntimeResponse(ok: false, state: state, message: "This VM has no KVM: this macOS doesn't let the app drive the VM's screen, keyboard and pointer.")
        }
        // The runner's window is usually in the background, where App Nap would stretch the waits between input events
        // many times over: a KVM request runs as latency-critical work.
        let activity = ProcessInfo.processInfo.beginActivity(
            options: [.userInitiated, .latencyCritical],
            reason: "Sending the KVM's input to the VM"
        )
        defer { ProcessInfo.processInfo.endActivity(activity) }
        do {
            if let input = request?.input, !input.isEmpty {
                try await kvm.perform(input)
            }
            if let screenshot = request?.screenshot {
                let written = try kvm.screenshot(screenshot)
                return RuntimeResponse(ok: true, state: state, kvm: true, screen: written.screen, image: written.image)
            }
            return RuntimeResponse(ok: true, state: state, kvm: true, screen: try kvm.screenSize())
        } catch {
            return RuntimeResponse(ok: false, state: Self.stateName(virtualMachine.state), message: error.localizedDescription)
        }
    }

    private func cleanup() {
        kvm = nil
        controlServer?.stop()
        controlServer = nil
        lock.release()
    }

    private func failAndTerminate(_ error: Error) {
        reporter.emit("error", vm: name, phase: "runtime", message: error.localizedDescription)
        terminating = true
        NSApplication.shared.terminate(nil)
    }

    static func stateName(_ state: VZVirtualMachine.State) -> String {
        switch state {
        case .stopped: "stopped"
        case .running: "running"
        case .paused: "paused"
        case .error: "error"
        case .starting: "starting"
        case .pausing: "pausing"
        case .resuming: "resuming"
        case .stopping: "stopping"
        case .saving: "saving"
        case .restoring: "restoring"
        @unknown default: "unknown"
        }
    }
}

@MainActor
enum VMWindowInputFocus {
    static let accessibilityIdentifier = "otti-vm-display"

    @discardableResult
    static func show(window: NSWindow, view: VZVirtualMachineView) -> Bool {
        view.setAccessibilityIdentifier(accessibilityIdentifier)
        window.initialFirstResponder = view
        window.makeKeyAndOrderFront(nil)
        return window.makeFirstResponder(view) && window.firstResponder === view
    }

    /// The text above the display is a plain label. A selectable label took
    /// keyboard focus when clicked, and clicking the display never took it back.
    static func banner(_ text: String) -> NSTextField {
        let banner = NSTextField(wrappingLabelWithString: text)
        banner.isSelectable = false
        banner.refusesFirstResponder = true
        return banner
    }

    /// Gives the display keyboard focus back, when its window becomes key or it is clicked.
    @discardableResult
    static func reclaim(window: NSWindow, view: VZVirtualMachineView) -> Bool {
        window.firstResponder === view || window.makeFirstResponder(view)
    }
}

/// The VM display, which takes keyboard focus whenever it is clicked.
final class VMDisplayView: VZVirtualMachineView {
    override func mouseDown(with event: NSEvent) {
        takeKeyboardFocus()
        super.mouseDown(with: event)
    }

    override func rightMouseDown(with event: NSEvent) {
        takeKeyboardFocus()
        super.rightMouseDown(with: event)
    }

    override func otherMouseDown(with event: NSEvent) {
        takeKeyboardFocus()
        super.otherMouseDown(with: event)
    }

    private func takeKeyboardFocus() {
        if let window { VMWindowInputFocus.reclaim(window: window, view: self) }
    }
}
