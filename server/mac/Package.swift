// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "rtsubs-mac",
    platforms: [.macOS("26.0")],
    dependencies: [
        // Local checkout cloned by ../../setup.sh (required because CohereMetal uses -Ounchecked)
        .package(path: "../../vendor/cohere-metal"),
        .package(path: "../common"),
    ],
    targets: [
        .executableTarget(
            name: "rtsubs-mac",
            dependencies: [
                .product(name: "CohereMetal", package: "cohere-metal"),
                .product(name: "CRtsubsDiarizer", package: "common"),
            ]
        ),
    ],
    swiftLanguageModes: [.v5]
)
