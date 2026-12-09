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
        .target(
            name: "CCohereAsr",
            publicHeadersPath: "include"
        ),
        .executableTarget(
            name: "rtsubs-mac",
            dependencies: [
                "CCohereAsr",
                .product(name: "CohereMetal", package: "cohere-metal"),
                .product(name: "CRtsubsDiarizer", package: "common"),
            ],
            linkerSettings: [
                .unsafeFlags(["../../vendor/cohere-asr.c/libcohere_asr_metal.a"]),
                .linkedFramework("Foundation"),
                .linkedFramework("Metal"),
            ]
        ),
    ],
    swiftLanguageModes: [.v5]
)
