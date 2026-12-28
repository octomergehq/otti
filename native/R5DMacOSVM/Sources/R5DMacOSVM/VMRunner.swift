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
    /// The KVM's other clients: the programs in the VM that use its own screen.
    private var screenSocket: ScreenSocket?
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
    /// Puts the line above the display back once macOS in the VM should have shut down, if it hasn't.
    private var shutDownWatch: Task<Void, Never>?
    /// Whether a command shuts macOS in the VM down now and waits for that: the VM's state is `stopping` meanwhile.
    private var commandShutsDown = false
    private var terminating = false
    private var terminationReplyPending = false
    /// Whether the VM couldn't start or stopped with an error: the command then fails.
    private var failed = false
    /// Keeps macOS from napping the app, for as long as it runs.
    private var staysAwake: NSObjectProtocol?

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
            paths: paths,
            // A saved state is restored only into the configuration it was saved from: a VM that an earlier version saved
            // gets the socket when macOS in it next starts up.
            screenSocket: assignedMACAddress || !FileManager.default.fileExists(atPath: saveStateURL.path) || SavedState.hasScreenSocket(saveStateURL)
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
        // Commands and agents ask the window for the VM's state and its KVM at any time, mostly while other windows cover
        // it or the Mac is locked. macOS would nap the app then: at its lowest priority, a busy Mac lets it wait for
        // seconds before it answers. The Mac may still sleep.
        staysAwake = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep, reason: "Running a macOS VM")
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
        // AppKit ends the app with success, whatever happened.
        if failed { exit(EXIT_FAILURE) }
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
        failed = true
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
        window.title = "Octomerge macOS VM — \(name)"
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
        // The programs in the VM that use its screen see the end of their connection now, rather than one that has gone
        // while the VM was saved.
        screenSocket?.close()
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
            try SavedState.note(screenSocket: !virtualMachine.socketDevices.isEmpty, on: temporarySave)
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

    /// Presses the VM's power button: in a session macOS asks to confirm that it shuts down, and at its login window it
    /// ignores the button. The command that asked may confirm it in the VM itself, for `seconds`; else a person does.
    /// Returns why the button couldn't be pressed, nil when it was.
    @discardableResult
    private func requestShutDown(confirmedFor seconds: Int? = nil) -> String? {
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
        if let seconds {
            noteShutDown(byCommandFor: seconds)
            return nil
        }
        reporter.emit(
            "state",
            vm: name,
            phase: "shutdown",
            message: "Asked macOS in the VM to shut down: confirm it in the VM. At its login window, macOS ignores the request: shut it down there. The window closes once macOS has shut down.",
            fields: ["state": "stopping"]
        )
        showBanner("Shutting down macOS in \(name): confirm it in the VM. At its login window, macOS ignores the request: shut it down there.")
        watchShutDown(for: 90) { runner in
            runner.reporter.emit(
                "warning",
                vm: runner.name,
                phase: "shutdown",
                message: "macOS in the VM hasn't shut down 90 seconds after it was asked to: at its login window it ignores the request, and in a session someone may have cancelled it."
            )
        }
        return nil
    }

    /// A command shuts macOS in the VM down and waits for that for `seconds`: the VM's state and the line above the
    /// display say so meanwhile. With 0 the command has given up.
    private func noteShutDown(byCommandFor seconds: Int) {
        if seconds > 0, !commandShutsDown {
            reporter.emit("state", vm: name, phase: "shutdown", message: "Shutting down macOS in the VM…", fields: ["state": "stopping"])
        }
        commandShutsDown = seconds > 0
        guard commandShutsDown else {
            shutDownWatch?.cancel()
            showBanner(nil)
            return
        }
        showBanner("Shutting down macOS in \(name)…")
        watchShutDown(for: seconds) { $0.commandShutsDown = false }
    }

    /// Puts the line above the display back after `seconds` when macOS in the VM still runs, and calls `overdue`.
    private func watchShutDown(for seconds: Int, overdue: @escaping @MainActor (VMRunner) -> Void) {
        shutDownWatch?.cancel()
        shutDownWatch = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(seconds) * 1_000_000_000)
            guard let self, !Task.isCancelled, self.virtualMachine.state == .running else { return }
            self.showBanner(nil)
            overdue(self)
        }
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
                    state: self.commandShutsDown && self.virtualMachine.state == .running ? "stopping" : Self.stateName(self.virtualMachine.state),
                    pid: getpid(),
                    kvm: self.kvm != nil
                )
            case "kvm":
                return await self.handleKVM(request.kvm)
            case "stop":
                if let failure = self.requestShutDown(confirmedFor: request.seconds.map(Self.shutDownSeconds)) {
                    return RuntimeResponse(ok: false, state: Self.stateName(self.virtualMachine.state), message: failure)
                }
                return RuntimeResponse(ok: true, state: Self.stateName(self.virtualMachine.state), accepted: true)
            case "stop-notice":
                self.noteShutDown(byCommandFor: Self.shutDownSeconds(request.seconds ?? 0))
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
        let password = AccountPassword(bundle: bundle)
        let kvm = VMKVM(
            virtualMachine: virtualMachine,
            view: vmView,
            keyboardIndex: kvmKeyboardIndex,
            pointerIndex: kvmPointerIndex,
            password: { try await password.read() }
        )
        self.kvm = kvm
        if let device = virtualMachine.socketDevices.first as? VZVirtioSocketDevice {
            offerScreen(kvm, on: device, password: password)
        }
    }

    /// Lets programs in the VM use its own screen, keyboard and pointer, through the program put into its shared folder.
    private func offerScreen(_ kvm: VMKVM, on device: VZVirtioSocketDevice, password: AccountPassword) {
        do {
            try GuestScreen.offer(in: paths.sharedDirectory(forBundle: bundle))
        } catch {
            reporter.emit(
                "warning",
                vm: name,
                phase: "kvm",
                message: "Programs in the VM can't use its screen: the program for that couldn't be put into its shared folder. \(error.localizedDescription)"
            )
            return
        }
        let socket = ScreenSocket(kvm: kvm, vmName: name, password: password)
        socket.listen(on: device)
        screenSocket = socket
        Task.detached(priority: .utility) { await TextReader.warmUp() }
    }

    /// A `kvm` request: its input events, then a look at the screen, whose size the answer has. One client's input goes
    /// after another's, in the order they came.
    private func handleKVM(_ request: KVMRequest?) async -> RuntimeResponse {
        let state = Self.stateName(virtualMachine.state)
        guard let kvm else {
            return RuntimeResponse(ok: false, state: state, message: "This VM has no KVM: this macOS doesn't let the app drive the VM's screen, keyboard and pointer.")
        }
        // The waits between input events have to be exact: a KVM request runs as latency-critical work.
        let activity = ProcessInfo.processInfo.beginActivity(
            options: [.userInitiated, .latencyCritical],
            reason: "Sending the KVM's input to the VM"
        )
        defer { ProcessInfo.processInfo.endActivity(activity) }
        do {
            if let input = request?.input, !input.isEmpty { try await kvm.send(input, by: KVMHand()) }
            var response = RuntimeResponse(ok: true, state: state, kvm: true, screen: try kvm.screenSize())
            guard let request, request.settle != nil || request.screenshot != nil || request.text != nil else { return response }
            let look = try await kvm.look(settle: request.settle, text: request.text)
            response.screen = look.picture.pixels.size
            response.settled = look.settled
            if let screenshot = request.screenshot { response.image = try await kvm.write(look.picture, to: screenshot) }
            response.text = try await look.lines()
            return response
        } catch {
            return RuntimeResponse(ok: false, state: Self.stateName(virtualMachine.state), message: error.localizedDescription)
        }
    }

    private func cleanup() {
        screenSocket?.close()
        screenSocket = nil
        kvm = nil
        controlServer?.stop()
        controlServer = nil
        lock.release()
    }

    private func failAndTerminate(_ error: Error) {
        reporter.emit("error", vm: name, phase: "runtime", message: error.localizedDescription)
        failed = true
        terminating = true
        NSApplication.shared.terminate(nil)
    }

    /// How long a command may say that it shuts macOS down: an hour at most.
    private static func shutDownSeconds(_ seconds: Int) -> Int { min(max(seconds, 0), 3_600) }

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
