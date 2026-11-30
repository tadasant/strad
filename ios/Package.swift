// swift-tools-version: 6.0
//
// strad's iOS client, split so that the half worth testing can be tested anywhere — the
// same split as the Zimmer iOS app (tadasant/zimmer `ios/`), which is the precedent for
// everything here.
//
// `StradKit` is Foundation-only — the home screen's tiles, the OAuth sign-in against
// strad's own authorization server, the MCP client, and the MCP Apps host rules the
// console enforces — so it builds and tests on Linux CI with no Xcode and no Apple
// Developer Program membership. `StradPlatform` is the Apple-only half (the Keychain);
// every file in it is behind `#if canImport(...)`.
//
// The app target itself (SwiftUI screens, the WKWebView that renders an app) lives in
// `App/`, driven by `App/Strad.xcodeproj`, because an iOS application bundle is not
// something SwiftPM builds.

import PackageDescription

let package = Package(
    name: "StradKit",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "StradKit", targets: ["StradKit"]),
        .library(name: "StradPlatform", targets: ["StradPlatform"]),
    ],
    targets: [
        .target(name: "StradKit"),
        .target(name: "StradPlatform", dependencies: ["StradKit"]),
        .testTarget(name: "StradKitTests", dependencies: ["StradKit"]),
    ]
)
