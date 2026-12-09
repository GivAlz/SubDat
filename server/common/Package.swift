// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "rtsubs-common",
    platforms: [.macOS("26.0")],
    products: [
        .library(name: "CRtsubsDiarizer", targets: ["CRtsubsDiarizer"]),
    ],
    targets: [
        .target(
            name: "CRtsubsDiarizer",
            publicHeadersPath: "include"
        ),
    ]
)
