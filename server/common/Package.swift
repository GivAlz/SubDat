// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "subdat-common",
    platforms: [.macOS("26.0")],
    products: [
        .library(name: "CSubdatDiarizer", targets: ["CSubdatDiarizer"]),
    ],
    targets: [
        .target(
            name: "CSubdatDiarizer",
            publicHeadersPath: "include"
        ),
    ]
)
