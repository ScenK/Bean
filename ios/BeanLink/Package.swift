// swift-tools-version: 6.0
import PackageDescription

// The connection, apart from the app so `swift test` runs it on the Mac.
let package = Package(
    name: "BeanLink",
    platforms: [.iOS("27.0"), .macOS(.v14)],
    products: [.library(name: "BeanLink", targets: ["BeanLink"])],
    dependencies: [
        .package(url: "https://github.com/apple/swift-nio-ssh.git", from: "0.15.5"),
        .package(url: "https://github.com/apple/swift-nio-transport-services.git", from: "1.28.1"),
    ],
    targets: [
        .target(name: "BeanLink", dependencies: [
            .product(name: "NIOSSH", package: "swift-nio-ssh"),
            .product(name: "NIOTransportServices", package: "swift-nio-transport-services"),
        ]),
        .testTarget(name: "BeanLinkTests", dependencies: ["BeanLink"]),
    ],
    swiftLanguageModes: [.v5]
)
