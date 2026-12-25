import AppKit
import Carbon
import Foundation

/// `guest-screen --secure-input`: what the keyboard types into in this login session, for a program that is to type there
/// with the KVM, which presses keys. Prints one line of JSON.
enum GuestKeyboard {
    private struct State: Encodable {
        /// Whether a password field has the focus.
        var secure: Bool
        /// The keyboard layout, or the input method when one is on (such as Japanese).
        var layout: String?
        /// The key of each character that one key types on the layout. An input method makes something else of the keys,
        /// so there are none then.
        var characters: [String: KVMStroke]?
        /// The same while Command is held, for a layout on which the keys then type other characters.
        var command: [String: KVMStroke]?
    }

    /// Terminals whose Secure Keyboard Entry, once it is chosen in their menu, is on at every prompt.
    private static let terminals: Set = ["com.apple.Terminal", "com.googlecode.iterm2"]

    static func main() -> Int32 {
        var state = State(secure: passwordFieldHasFocus())
        if let source = source(secure: state.secure) {
            state.layout = source.id
            if let layout = source.layout {
                let characters = characters(of: layout)
                let command = Self.characters(of: layout, command: true)
                state.characters = characters.typing
                if characters.plain != command.plain { state.command = command.typing }
            }
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes, .sortedKeys]
        guard let line = try? encoder.encode(state) else { return GuestScreen.fail("Could not describe the keyboard.") }
        try? FileHandle.standardOutput.write(contentsOf: line + Data([0x0A]))
        return EXIT_SUCCESS
    }

    /// Whether an app keeps other programs from seeing the keys (secure event input), as every password field does while it
    /// has the focus. A terminal in front does so because its user chose it, and shows what is typed: that is none. Another
    /// program that keeps it on, such as a password manager, can't be told from a password field.
    private static func passwordFieldHasFocus() -> Bool {
        IsSecureEventInputEnabled() && !terminals.contains(NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? "")
    }

    /// The keyboard layout that is on, or the input method, which has no layout here. macOS types with a layout for Latin
    /// letters in a password field, whatever is on.
    private static func source(secure: Bool) -> (id: String?, layout: Data?)? {
        func described(_ source: TISInputSource) -> (id: String?, layout: Data?) {
            func property(_ key: CFString) -> CFTypeRef? {
                TISGetInputSourceProperty(source, key).map { Unmanaged<CFTypeRef>.fromOpaque($0).takeUnretainedValue() }
            }
            let isLayout = property(kTISPropertyInputSourceType) as? String == kTISTypeKeyboardLayout as String?
            return (property(kTISPropertyInputSourceID) as? String, isLayout ? property(kTISPropertyUnicodeKeyLayoutData) as? Data : nil)
        }
        let current = TISCopyCurrentKeyboardInputSource().map { described($0.takeRetainedValue()) }
        if secure, current?.layout == nil, let latin = TISCopyCurrentASCIICapableKeyboardLayoutInputSource() {
            return described(latin.takeRetainedValue())
        }
        return current
    }

    /// The characters `layout` types with one key: `plain` without a modifier but Command, by key code, and `typing` with
    /// Shift and Option too, of which the fewest are named. An accent that waits for a letter is none.
    private static func characters(of layout: Data, command: Bool = false) -> (plain: [UInt16: String], typing: [String: KVMStroke]) {
        var plain: [UInt16: String] = [:]
        var typing: [String: KVMStroke] = [:]
        let keyboard = UInt32(LMGetKbdType())
        layout.withUnsafeBytes { bytes in
            guard let table = bytes.baseAddress?.assumingMemoryBound(to: UCKeyboardLayout.self) else { return }
            for (shift, option) in [(false, false), (true, false), (false, true), (true, true)] {
                let modifiers = (shift ? shiftKey : 0) | (option ? optionKey : 0) | (command ? cmdKey : 0)
                for code in UInt16(0)...50 {
                    var dead: UInt32 = 0
                    var length = 0
                    var units = [UniChar](repeating: 0, count: 16)
                    let status = UCKeyTranslate(
                        table,
                        code,
                        UInt16(kUCKeyActionDown),
                        UInt32(modifiers >> 8 & 0xFF),
                        keyboard,
                        0,
                        &dead,
                        units.count,
                        &length,
                        &units
                    )
                    guard status == noErr, dead == 0, length > 0 else { continue }
                    let text = String(utf16CodeUnits: units, count: length)
                    guard !text.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }) else { continue }
                    if !shift, !option { plain[code] = text }
                    if typing[text] == nil { typing[text] = KVMStroke(code: code, shift: shift ? true : nil, option: option ? true : nil) }
                }
            }
        }
        return (plain, typing)
    }
}
