// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "TaroBirdWatchCore",
    platforms: [.macOS(.v13), .iOS(.v15), .watchOS(.v10)],
    products: [.library(name: "TaroBirdWatchCore", targets: ["TaroBirdWatchCore"])],
    targets: [
        .target(name: "TaroBirdWatchCore"),
        .executableTarget(name: "CoreVerification", dependencies: ["TaroBirdWatchCore"], path: "Tools/CoreVerification"),
        .testTarget(name: "TaroBirdWatchCoreTests", dependencies: ["TaroBirdWatchCore"])
    ]
)
