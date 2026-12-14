// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "subdat-mac",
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
        .target(
            name: "SubdatVad"
        ),
        .executableTarget(
            name: "subdat-mac",
            dependencies: [
                "CCohereAsr",
                "SubdatVad",
                .product(name: "CohereMetal", package: "cohere-metal"),
                .product(name: "CSubdatDiarizer", package: "common"),
            ],
            linkerSettings: [
                .unsafeFlags(["../../vendor/cohere-asr.c/libcohere_asr_metal.a"]),
                .linkedFramework("Foundation"),
                .linkedFramework("Metal"),
            ]
        ),
        .testTarget(
            name: "SubdatVadTests",
            dependencies: ["SubdatVad"]
        ),
    ],
    swiftLanguageModes: [.v5]
)
