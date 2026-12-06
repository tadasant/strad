import Foundation
import StradKit

/// What this build was configured with, read once from `Info.plist`, plus the debug
/// fixture's launch arguments.
///
/// No hostname is written in this repository's source: the gateway a build defaults to is
/// the `STRAD_DEFAULT_BASE_URL` build setting (→ `StradDefaultBaseURL`), and the apps a fresh
/// install shows are `STRAD_DEFAULT_APPS` (→ `StradDefaultApps`). `ios/bin/testflight` passes
/// both from the `testflight` environment's variables. Settings lets a person type another
/// address, and the editor changes the tiles, so neither is fixed by the build.
enum AppConfiguration {
    static var defaultBaseURL: URL? {
        ServerURL.parse(Bundle.main.object(forInfoDictionaryKey: "StradDefaultBaseURL") as? String)
    }

    static var defaultApps: [String] {
        HomeScreen.seedSlugs(from: Bundle.main.object(forInfoDictionaryKey: "StradDefaultApps") as? String)
    }

    /// The Zimmer button's server, from `ZIMMER_DEFAULT_BASE_URL` (empty in every build here;
    /// Settings takes it).
    static var zimmerDefaultBaseURL: URL? {
        ServerURL.parse(Bundle.main.object(forInfoDictionaryKey: "ZimmerDefaultBaseURL") as? String)
    }

    /// Where the Zimmer button's `/mcp` goes, from `ZIMMER_MCP_BASE_URL`. Empty (every build
    /// here): the zone-mTLS host `ClientCertificateProfile.zoneMTLSHosts` names for Zimmer's
    /// address. Honoured only for a Zimmer that table knows, and only for a host on the
    /// certificate's list (`ZimmerConnection.route`); set it to Zimmer's own address to keep
    /// `/mcp` there.
    static var zimmerMCPBaseURL: URL? {
        ServerURL.parse(Bundle.main.object(forInfoDictionaryKey: "ZimmerMCPBaseURL") as? String)
    }

    /// The client id Zimmer has built in for this app, from `ZIMMER_OAUTH_CLIENT_ID`
    /// (`strad-ios` in every configuration). Empty falls back to the same built-in id; the
    /// app never registers itself with Zimmer.
    static var zimmerClientID: String? {
        let raw = (Bundle.main.object(forInfoDictionaryKey: "ZimmerOAuthClientID") as? String ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return raw.isEmpty ? nil : raw
    }

    static var environment: BuildEnvironment {
        BuildEnvironment(label: Bundle.main.object(forInfoDictionaryKey: "StradBuildEnvironment") as? String)
    }

    static var version: String {
        let short = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?"
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "?"
        return "\(short) (\(build))"
    }

    #if DEBUG
    /// `-StradFixture`: an in-memory strad (`FixtureStrad`), signed in, no network. What the
    /// UI tests and the screenshots drive, because an agent cannot complete a Google sign-in.
    static var isFixture: Bool { ProcessInfo.processInfo.arguments.contains("-StradFixture") }
    /// `-StradFixtureApps a,b`: the slugs the fixture's grant reaches. Default: the seed plus two.
    static var fixtureSlugs: [String] {
        let args = ProcessInfo.processInfo.arguments
        if let i = args.firstIndex(of: "-StradFixtureApps"), i + 1 < args.count {
            return HomeScreen.seedSlugs(from: args[i + 1])
        }
        return Array(Set(defaultApps + ["recipe-box", "good-eggs"])).sorted()
    }
    /// `-StradFixtureSeed a,b`: the app tiles a fixture run's home screen starts with, in
    /// place of `STRAD_DEFAULT_APPS`. A fixture run keeps its home screen in memory, so
    /// one run's edits never reach the next.
    static var fixtureSeed: [String]? {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "-StradFixtureSeed"), i + 1 < args.count else { return nil }
        return HomeScreen.seedSlugs(from: args[i + 1])
    }
    /// `-StradFixtureOpen <slug>`: open that app on launch.
    static var fixtureOpen: String? {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "-StradFixtureOpen"), i + 1 < args.count else { return nil }
        return args[i + 1]
    }
    /// `-StradFixtureClientCertificate installed|expiring`: the fixture's Zimmer client
    /// certificate starts installed, or installed and inside its renewal warning. Without
    /// it, the fixture starts with none.
    static var fixtureClientCertificate: FixtureClientCertificateStore.Start {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "-StradFixtureClientCertificate"), i + 1 < args.count else { return .none }
        return FixtureClientCertificateStore.Start(rawValue: args[i + 1]) ?? FixtureClientCertificateStore.Start.none
    }
    /// `-StradFixtureZimmerFail <n>`: the fixture Zimmer's first n sends fail as an
    /// unreachable Zimmer would, so a run can see a send come back to the composer.
    static var fixtureZimmerFailures: Int {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "-StradFixtureZimmerFail"), i + 1 < args.count else { return 0 }
        return max(0, Int(args[i + 1]) ?? 0)
    }
    /// `-StradFixtureZimmerDelay <seconds>`: how long the fixture Zimmer takes to answer, so a
    /// run can close the composer while a send is still out.
    static var fixtureZimmerDelay: Duration {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "-StradFixtureZimmerDelay"), i + 1 < args.count else { return .zero }
        let seconds = Double(args[i + 1]) ?? 0
        return seconds.isFinite && seconds > 0 ? .milliseconds(Int(min(seconds, 600) * 1_000)) : .zero
    }
    #else
    static var isFixture: Bool { false }
    static var fixtureSlugs: [String] { [] }
    static var fixtureSeed: [String]? { nil }
    static var fixtureOpen: String? { nil }
    static var fixtureClientCertificate: FixtureClientCertificateStore.Start { .none }
    static var fixtureZimmerFailures: Int { 0 }
    static var fixtureZimmerDelay: Duration { .zero }
    #endif
}
