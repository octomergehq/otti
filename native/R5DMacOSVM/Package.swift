// swift-tools-version: 6.1
import PackageDescription

let package = Package(
    name: "R5DMacOSVM",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "R5DMacOSVM", targets: ["R5DMacOSVM"]),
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
            ]
        ),
    ]
)
