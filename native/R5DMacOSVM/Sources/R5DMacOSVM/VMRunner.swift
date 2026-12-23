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
    /// Whether this start gave the VM the MAC address its manifest keeps from now on. A state that an earlier version
    /// saved has another address, so it can't be restored.
    private let assignedMACAddress: Bool
    /// Why this Mac can't save the VM's state, when it can't: closing the window then offers to shut macOS down instead.
    private let saveUnsupportedReason: String?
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
    private var banner: NSTextField?
    /// Whether the window waits for this Mac to be unlocked to restore the VM's saved state.
    private var waitingForUnlock = false
    /// Whether `stop` asked the window to quit while it waited for the unlock: it then quits and keeps the saved state.
    private var quitWhileWaiting = false
    /// Puts the line above the display back 90 seconds after macOS in the VM was asked to shut down, if it hasn't.
    private var shutDownWatch: Task<Void, Never>?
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
        lock = try VMExclusiveLock(url: paths.lockFile(for: name), vmName: name)
        var manifest = try VMManifest.load(from: manifestURL)
        guard manifest.installState == .installed else {
            throw VMError.invalidVM("VM \(name) has not completed macOS installation.")
        }
        // A VM made by an earlier version has no MAC address yet: it keeps the one it gets now.
        assignedMACAddress = manifest.macAddress == nil
        if assignedMACAddress {
            manifest.macAddress = VMConfigurationFactory.newMACAddress()
            manifest.updatedAt = Date()
            try manifest.write(to: manifestURL)
        }
        self.manifest = manifest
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
            saveUnsupportedReason = nil
        } catch {
            saveUnsupportedReason = error.localizedDescription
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
                if let saveUnsupportedReason {
                    reporter.emit(
                        "warning",
                        vm: name,
                        phase: "save",
                        message: "This Mac can't save the VM's state (\(saveUnsupportedReason)): closing its window offers to shut down macOS in the VM instead."
                    )
                }
                try await startOrRestore()
            } catch {
                failAndTerminate(error)
            }
        }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard !terminating else { return terminationReplyPending ? .terminateLater : .terminateNow }
        switch virtualMachine.state {
        case .running, .paused:
            if let saveUnsupportedReason {
                offerShutDown(
                    message: "\(name)'s state can't be saved on this Mac",
                    information: "\(saveUnsupportedReason)\n\nTo close the window, shut down macOS in the VM."
                )
                return .terminateCancel
            }
            terminating = true
            terminationReplyPending = true
            let running = virtualMachine.state == .running
            Task { @MainActor in
                if running {
                    await pauseSaveAndTerminate()
                } else {
                    await saveAndTerminate()
                }
            }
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
        let banner = VMWindowInputFocus.banner(GuestSetup.instructions(bundle: bundle, sharedDirectory: paths.sharedDirectory(forBundle: bundle), vmName: name))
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
        self.banner = banner
        vmView = view
    }

    /// What the line above the display says: the guest setup's instructions, or `message` while the window waits.
    private func showBanner(_ message: String?) {
        banner?.stringValue = message ?? GuestSetup.instructions(bundle: bundle, sharedDirectory: paths.sharedDirectory(forBundle: bundle), vmName: name)
    }

    private func startOrRestore() async throws {
        guard FileManager.default.fileExists(atPath: saveStateURL.path) else {
            try await virtualMachine.start()
            reporter.emit("state", vm: name, phase: "runtime", message: "VM started.", fields: ["state": "running"])
            return
        }
        // Right after an unlock, the VM service may need a moment before it can use its key again: the restore is retried
        // for a few seconds before its failure counts, so that the unlock can't cost the saved state.
        var retriesAfterUnlock = 0
        var announce = true
        while true {
            if announce {
                reporter.emit("progress", vm: name, phase: "restore", message: "Restoring saved VM state…")
                announce = false
            }
            do {
                try await virtualMachine.restoreMachineStateFrom(url: saveStateURL)
                break
            } catch {
                // Apple's VM service can decrypt a saved state only while this Mac is unlocked: the state is kept, and
                // the VM resumes once the Mac is unlocked. A state an earlier version saved can't be restored anyway.
                if !assignedMACAddress, ScreenLock.isLocked {
                    guard await waitForUnlock() else {
                        reporter.emit(
                            "state",
                            vm: name,
                            phase: "restore",
                            message: "Stopped while waiting for this Mac to be unlocked; the VM keeps its saved state.",
                            fields: ["state": "saved"]
                        )
                        terminating = true
                        NSApplication.shared.terminate(nil)
                        return
                    }
                    retriesAfterUnlock = 5
                    announce = true
                    continue
                }
                if retriesAfterUnlock > 0 {
                    retriesAfterUnlock -= 1
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                    continue
                }
                try await startAgain(afterRestoreError: error)
                return
            }
        }
        try FileManager.default.removeItem(at: saveStateURL)
        try await virtualMachine.resume()
        reporter.emit("state", vm: name, phase: "runtime", message: "VM resumed.", fields: ["state": "running"])
    }

    /// Waits until this Mac is unlocked, saying so in the window and in the command's output; false when `stop` asked
    /// the window to quit meanwhile. Closing the window meanwhile quits too. Both keep the saved state.
    private func waitForUnlock() async -> Bool {
        reporter.emit(
            "progress",
            vm: name,
            phase: "restore",
            message: "Waiting for this Mac to be unlocked: macOS can read the VM's saved state only while the Mac is unlocked…"
        )
        showBanner("Unlock this Mac to resume \(name): macOS can read the VM's saved state only while the Mac is unlocked.")
        waitingForUnlock = true
        defer { waitingForUnlock = false }
        while ScreenLock.isLocked, !quitWhileWaiting {
            try? await Task.sleep(nanoseconds: 500_000_000)
        }
        showBanner(nil)
        return !quitWhileWaiting
    }

    /// Starts macOS in the VM again after its saved state couldn't be restored, and says why, in the window and in the
    /// command's output. Such a state can't be restored later either, so it is deleted.
    private func startAgain(afterRestoreError error: Error) async throws {
        try? FileManager.default.removeItem(at: saveStateURL)
        let reason = assignedMACAddress
            ? "Its state was saved by an earlier version of this app, which gave the VM a new network address at every start, and a saved state can be restored only into the configuration it was saved from."
            : "Its saved state doesn't fit the VM's configuration or this Mac any more, for example after macOS or this app was updated. (\(error.localizedDescription))"
        reporter.emit(
            "warning",
            vm: name,
            phase: "restore",
            message: "The VM couldn't resume from its saved state, so macOS in it starts up again. \(reason)",
            fields: ["reason": assignedMACAddress ? "earlier-version" : "incompatible"]
        )
        try await virtualMachine.start()
        reporter.emit("state", vm: name, phase: "runtime", message: "VM started.", fields: ["state": "running"])
        showNotice(
            message: "\(name) couldn't resume where it was",
            information: "\(reason)\n\nmacOS in the VM started up again, as after a power cut: the apps that were open in it are closed, and what they hadn't saved is lost."
        )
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
            offerShutDown(
                message: "\(name) couldn't be paused to save its state",
                information: "\(error.localizedDescription)\n\nThe VM keeps running. To close the window, shut down macOS in the VM."
            )
        }
    }

    private func saveAndTerminate() async {
        let temporarySave = saveStateURL.appendingPathExtension("tmp")
        do {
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
            try? FileManager.default.removeItem(at: temporarySave)
            terminating = false
            terminationReplyPending = false
            try? await virtualMachine.resume()
            NSApplication.shared.reply(toApplicationShouldTerminate: false)
            offerShutDown(
                message: "\(name)'s state couldn't be saved",
                information: "\(error.localizedDescription)\n\nThe VM keeps running. To close the window, shut down macOS in the VM."
            )
        }
    }

    /// Says in the window why closing it can't save the VM's state, and offers to shut down macOS in the VM instead:
    /// the window closes once macOS has shut down.
    private func offerShutDown(message: String, information: String) {
        reporter.emit("warning", vm: name, phase: "save", message: "\(message). \(information)")
        guard let window else { return }
        if let sheet = window.attachedSheet { window.endSheet(sheet) }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = message
        alert.informativeText = information
        alert.addButton(withTitle: "Shut Down")
        alert.addButton(withTitle: "Keep Running")
        Task { @MainActor in
            let response = await alert.beginSheetModal(for: window)
            if response == .alertFirstButtonReturn {
                requestShutDown()
            } else {
                reporter.emit("state", vm: name, phase: "save", message: "The VM keeps running.", fields: ["state": "running"])
            }
            reclaimDisplayFocus()
        }
    }

    /// Asks macOS in the VM to shut down: in a session macOS asks to confirm it, and at its login window it ignores the
    /// request. Until macOS has shut down, or for 90 seconds, the line above the display says so. Returns why the
    /// request couldn't be made, nil when it was.
    @discardableResult
    private func requestShutDown() -> String? {
        guard virtualMachine.canRequestStop else {
            let message = "macOS in the VM can't be asked to shut down right now."
            reporter.emit("error", vm: name, phase: "shutdown", message: message)
            return message
        }
        do {
            try virtualMachine.requestStop()
        } catch {
            let message = "Could not ask macOS in the VM to shut down: \(error.localizedDescription)"
            reporter.emit("error", vm: name, phase: "shutdown", message: message)
            return message
        }
        reporter.emit(
            "state",
            vm: name,
            phase: "shutdown",
            message: "Asked macOS in the VM to shut down: confirm it in the VM. At its login window, macOS ignores the request: shut it down there. The window closes once macOS has shut down.",
            fields: ["state": "stopping"]
        )
        showBanner("Shutting down macOS in \(name): confirm it in the VM. At its login window, macOS ignores the request: shut it down there.")
        shutDownWatch?.cancel()
        shutDownWatch = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 90_000_000_000)
            guard let self, !Task.isCancelled, self.virtualMachine.state == .running else { return }
            self.showBanner(nil)
            self.reporter.emit(
                "warning",
                vm: self.name,
                phase: "shutdown",
                message: "macOS in the VM hasn't shut down 90 seconds after it was asked to: at its login window it ignores the request, and in a session someone may have cancelled it."
            )
        }
        return nil
    }

    /// Shows `message` in a sheet on the window, which the VM keeps running behind.
    private func showNotice(message: String, information: String) {
        guard let window else { return }
        if let sheet = window.attachedSheet { window.endSheet(sheet) }
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = message
        alert.informativeText = information
        alert.addButton(withTitle: "OK")
        Task { @MainActor in
            _ = await alert.beginSheetModal(for: window)
            reclaimDisplayFocus()
        }
    }

    private func reclaimDisplayFocus() {
        guard let window, let vmView else { return }
        VMWindowInputFocus.reclaim(window: window, view: vmView)
    }

    private func startControlServer() throws {
        let server = RuntimeControlServer(socketURL: try paths.socketFile(for: name)) { [weak self] request in
            guard let self else { return RuntimeResponse(ok: false, message: "VM runner is exiting.") }
            // While the window waits for an unlock, the VM hasn't started: stopping it quits and keeps its saved state.
            if self.waitingForUnlock {
                switch request.command {
                case "status":
                    return RuntimeResponse(ok: true, state: "waiting for unlock", pid: getpid(), kvm: self.kvm != nil)
                case "stop", "force-stop":
                    // The wait sees it within half a second, after this response has gone back to the command that asked.
                    self.quitWhileWaiting = true
                    return RuntimeResponse(ok: true, state: "saved", accepted: true)
                case "kvm":
                    return RuntimeResponse(
                        ok: false,
                        state: "waiting for unlock",
                        message: "VM \(self.name) waits for this Mac to be unlocked to resume from its saved state: its screen, keyboard and pointer work once it runs."
                    )
                default:
                    break
                }
            }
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
                if let failure = self.requestShutDown() {
                    return RuntimeResponse(ok: false, state: Self.stateName(self.virtualMachine.state), message: failure)
                }
                return RuntimeResponse(ok: true, state: Self.stateName(self.virtualMachine.state), accepted: true)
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

    /// A `kvm` request: its input events, then its screenshot and the text on the screen; the answer has the screen's
    /// size. Requests run one at a time, in the order they came.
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
            var response = RuntimeResponse(ok: true, state: state, kvm: true, screen: try kvm.screenSize())
            if let screenshot = request?.screenshot {
                let written = try kvm.screenshot(screenshot)
                response.screen = written.screen
                response.image = written.image
            }
            if let text = request?.text {
                response.text = try kvm.readText(text)
            }
            return response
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

/// Whether this login session's screen is locked. Apple's VM service decrypts a saved state with a key of this Mac's
/// Secure Enclave, which it can use only while the session is unlocked: restoring fails with "permission denied" before.
enum ScreenLock {
    static var isLocked: Bool {
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        return session["CGSSessionScreenIsLocked"] as? Bool ?? false
    }
}
