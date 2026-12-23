// The privacy permissions of the app this runs in (check-privacy.command), as JSON.
import ApplicationServices
import CoreGraphics
import Foundation
import IOKit.hid

let granted: [String: Bool] = [
    "accessibility": AXIsProcessTrusted(),
    "screenRecording": CGPreflightScreenCaptureAccess(),
    "inputMonitoring": IOHIDCheckAccess(kIOHIDRequestTypeListenEvent) == kIOHIDAccessTypeGranted,
    "postEvents": CGPreflightPostEventAccess(),
]
let data = try JSONSerialization.data(withJSONObject: granted, options: [.sortedKeys])
print(String(decoding: data, as: UTF8.self))
