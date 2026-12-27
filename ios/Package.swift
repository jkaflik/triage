// swift-tools-version: 6.0

import PackageDescription

let package = Package(
    name: "TriageKit",
    platforms: [
        .iOS(.v17),
        .macOS(.v14),
    ],
    products: [
        .library(
            name: "TriageKit",
            targets: ["TriageKit"]
        ),
    ],
    targets: [
        .target(
            name: "TriageKit"
        ),
        .testTarget(
            name: "TriageKitTests",
            dependencies: ["TriageKit"]
        ),
    ]
)
