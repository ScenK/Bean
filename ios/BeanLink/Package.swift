// swift-tools-version: 6.0
import PackageDescription

// The connection to a Bean core, apart from the app so `swift test` runs it on a Mac.
let package = Package(
    name: "BeanLink",
    platforms: [.iOS("27.0"), .macOS(.v14)],
    products: [.library(name: "BeanLink", targets: ["BeanLink"])],
    dependencies: [
        .package(url: "https://github.com/apple/swift-nio.git", from: "2.106.1"),
        .package(url: "https://github.com/apple/swift-nio-ssh.git", from: "0.15.5"),
        .package(url: "https://github.com/apple/swift-nio-transport-services.git", from: "1.28.1"),
    ],
    targets: [
        .target(name: "BeanLink", dependencies: [
            .product(name: "NIOCore", package: "swift-nio"),
            .product(name: "NIOSSH", package: "swift-nio-ssh"),
            .product(name: "NIOTransportServices", package: "swift-nio-transport-services"),
        ]),
        .testTarget(name: "BeanLinkTests", dependencies: [
            "BeanLink",
            .product(name: "NIOCore", package: "swift-nio"),
            .product(name: "NIOSSH", package: "swift-nio-ssh"),
            .product(name: "NIOTransportServices", package: "swift-nio-transport-services"),
        ]),
    ]
)
