// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "rtsubs-mac",
    platforms: [.macOS("26.0")],
    dependencies: [
        // Local checkout cloned by ../../setup.sh (required because CohereMetal uses -Ounchecked)
        .package(path: "../../vendor/cohere-metal"),
    ],
    targets: [
        .executableTarget(
            name: "rtsubs-mac",
            dependencies: [
                .product(name: "CohereMetal", package: "cohere-metal"),
            ]
        ),
    ],
    swiftLanguageModes: [.v5]
)
