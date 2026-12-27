// swift-tools-version: 6.0

import PackageDescription

let package = Package(
    name: "TriageKit",
    defaultLocalization: "en",
    platforms: [
        .iOS(.v17),
        .macOS(.v14),
    ],
    products: [
        .library(name: "TriageKit", targets: ["TriageKit"]),
        .library(name: "TriageUI", targets: ["TriageUI"]),
    ],
    targets: [
        .target(name: "TriageKit", resources: [.process("Resources")]),
        .target(name: "TriageUI", dependencies: ["TriageKit"], resources: [.process("Resources")]),
        .testTarget(name: "TriageKitTests", dependencies: ["TriageKit"]),
        .testTarget(name: "TriageUITests", dependencies: ["TriageUI", "TriageKit"]),
    ]
)
