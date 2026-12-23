// swift-tools-version: 6.1
import PackageDescription

let package = Package(
    name: "R5DMacOSVM",
    platforms: [.macOS(.v14)],
    products: [
        // The app's executable, OttiMacOSVM.app/Contents/MacOS/OttiMacOSVM.
        .executable(name: "OttiMacOSVM", targets: ["R5DMacOSVM"]),
    ],
    targets: [
        .executableTarget(
            name: "R5DMacOSVM",
            swiftSettings: [
                .unsafeFlags(["-parse-as-library"]),
            ],
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("Virtualization"),
                .linkedFramework("Vision"),
                .linkedLibrary("sqlite3"),
            ]
        ),
    ]
)
