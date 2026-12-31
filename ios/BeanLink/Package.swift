// swift-tools-version: 6.0
import PackageDescription

// The connection to a Bean core, apart from the app so `swift test` runs it on a Mac.
let package = Package(
    name: "BeanLink",
    platforms: [.iOS("27.0"), .macOS(.v14)],
    products: [.library(name: "BeanLink", targets: ["BeanLink"])],
    targets: [
        .target(name: "BeanLink"),
        .testTarget(name: "BeanLinkTests", dependencies: ["BeanLink"]),
    ]
)
