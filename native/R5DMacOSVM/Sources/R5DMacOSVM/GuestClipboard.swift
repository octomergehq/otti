import AppKit
import Carbon
import Foundation

/// `guest-screen --paste`: puts a text on the clipboard, for a program that then has the KVM press Command-V, and puts
/// back what was there.
///
/// Reads one line, `{"text":"…"}`, and answers `{"ready":true}` once the text is on the clipboard. When its standard input
/// ends, the clipboard gets its earlier contents back, unless something else was copied meanwhile.
enum GuestClipboard {
    private struct Request: Decodable {
        var text: String
    }

    private struct Ready: Encodable {
        var ready = true
        /// False when the earlier contents won't come back: reading them would make macOS ask the user.
        var restores: Bool?
    }

    /// Marks contents that are there for a moment only, for clipboard managers (nspasteboard.org).
    private static let transient = NSPasteboard.PasteboardType("org.nspasteboard.TransientType")

    static func main() -> Int32 {
        guard let line = readLine(), let request = try? JSONDecoder().decode(Request.self, from: Data(line.utf8)) else {
            return GuestScreen.fail("Expected a line of JSON with the text to paste.")
        }
        let clipboard = NSPasteboard.general
        let earlier = contents(of: clipboard)
        let item = NSPasteboardItem()
        clipboard.prepareForNewContents(with: .currentHostOnly)
        guard item.setString(request.text, forType: .string), item.setData(Data(), forType: transient), put([item], on: clipboard) else {
            return GuestScreen.fail("Could not put the text on the clipboard.")
        }
        let change = clipboard.changeCount
        guard let ready = try? JSONEncoder().encode(Ready(restores: earlier == nil ? false : nil)) else { return EXIT_FAILURE }
        try? FileHandle.standardOutput.write(contentsOf: ready + Data([0x0A]))
        while readLine() != nil {}
        guard let earlier, clipboard.changeCount == change else { return EXIT_SUCCESS }
        clipboard.clearContents()
        return put(earlier, on: clipboard) ? EXIT_SUCCESS : GuestScreen.fail("Could not put the clipboard's earlier contents back.")
    }

    /// Writes `items` so that they stay when this program ends: macOS otherwise asks it for most of their contents later,
    /// and drops what it hasn't got by then, such as all but the first few of the files that were copied.
    private static func put(_ items: [NSPasteboardItem], on clipboard: NSPasteboard) -> Bool {
        if items.isEmpty { return true }
        var shared: Pasteboard?
        guard clipboard.writeObjects(items), PasteboardCreate(kPasteboardClipboard as CFString, &shared) == noErr, let shared else { return false }
        return PasteboardResolvePromises(shared) == noErr
    }

    /// Copies of what is on the clipboard, with every kind of its contents; nil when macOS would ask the user first.
    private static func contents(of clipboard: NSPasteboard) -> [NSPasteboardItem]? {
        if #available(macOS 15.4, *), clipboard.accessBehavior != .alwaysAllow { return nil }
        return (clipboard.pasteboardItems ?? []).map { item in
            let copy = NSPasteboardItem()
            for type in item.types {
                if let data = item.data(forType: type) { copy.setData(data, forType: type) }
            }
            return copy
        }
    }
}
