import Foundation

/// The MCP Apps host rules, as the console enforces them (`src/ui/apps.ts`), for a host
/// that is a phone rather than a browser tab.
///
/// The console renders a server's `ui://` page in an opaque-origin sandboxed frame and runs
/// the page's tool calls as the signed-in human. The phone does the same job natively: it
/// reads the page over `/mcp` with the app's OAuth token, renders it in a `WKWebView` that
/// holds no cookies and may load nothing (`contentSecurityPolicy`), and answers the page's
/// JSON-RPC over a script-message bridge (`AppBridge`). Every rule the console applies to
/// what a page may DO is applied here too, in the same order, and each is pinned by a test
/// in `AppHostTests` named after the console behaviour it mirrors.
public enum AppHost {
    /// The MCP Apps mimeType for an HTML UI resource.
    public static let mimeType = "text/html;profile=mcp-app"

    /// `_meta.ui.resourceUri` (or the deprecated flat `ui/resourceUri`), or nil.
    public static func toolResourceURI(_ meta: JSONValue?) -> String? {
        let uri = meta?["ui"]?["resourceUri"]?.stringValue ?? meta?["ui/resourceUri"]?.stringValue
        guard let uri, uri.hasPrefix("ui://") else { return nil }
        return uri
    }

    /// `_meta.ui.visibility`, defaulting to the spec's `["model", "app"]`.
    public static func toolVisibility(_ meta: JSONValue?) -> [String] {
        guard let list = meta?["ui"]?["visibility"]?.arrayValue else { return ["model", "app"] }
        return list.map { $0.stringValue ?? $0.jsonString }
    }

    /// An `https://` origin the CSP may name, or nil — strict, because it is spliced into
    /// a policy and a `;` or a space would add a directive of the server's choosing.
    public static func cspOrigin(_ value: JSONValue?) -> String? {
        guard let raw = value?.stringValue else { return nil }
        let label = "[a-z0-9]([a-z0-9-]*[a-z0-9])?"
        let pattern = "^https://(\\*\\.)?\(label)(\\.\(label))+(:[0-9]{1,5})?$"
        guard raw.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil else { return nil }
        return raw.lowercased()
    }

    /// `_meta.ui.csp.resourceDomains`, from every place the resource put it.
    public static func declaredDomains(_ metas: [JSONValue?]) -> [String] {
        var out: [String] = []
        for meta in metas {
            for entry in meta?["ui"]?["csp"]?["resourceDomains"]?.arrayValue ?? [] {
                if let origin = cspOrigin(entry), !out.contains(origin) { out.append(origin) }
            }
        }
        return out
    }

    /// The address the page is loaded at. A reserved `.invalid` name that can never
    /// resolve: the document is handed to the web view whole (`loadSimulatedRequest`), so
    /// nothing is fetched from it, and the `sandbox` directive gives the page an opaque
    /// origin whatever this says.
    public static func documentURL(slug: String) -> URL {
        URL(string: "https://\(Tile.isValidSlug(slug) ? slug : "app").app.invalid/")!
    }

    /// The console's frame policy (`frameCsp`), as the RESPONSE HEADER the page is loaded
    /// with. A header, not only a `<meta>`, for two reasons: `sandbox` (no
    /// `allow-same-origin`, so the page has an opaque origin and no storage) and
    /// `frame-ancestors` exist only as headers, and a header cannot be dodged by the
    /// page's own markup, which a `<meta>` placed by text matching can.
    public static func contentSecurityPolicy(domains: [String]) -> String {
        let extra = domains.isEmpty ? "" : " " + domains.joined(separator: " ")
        return [
            "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox",
            "default-src 'none'",
            "script-src 'unsafe-inline'",
            "style-src 'unsafe-inline'",
            "img-src data: blob:\(extra)",
            "font-src data:\(extra)",
            "media-src data: blob:\(extra)",
            "connect-src 'none'",
            "frame-src 'none'",
            "form-action 'none'",
            "base-uri 'none'",
            "frame-ancestors 'none'",
        ].joined(separator: "; ")
    }

    /// The headers of the simulated response the page arrives in.
    public static func responseHeaders(domains: [String]) -> [String: String] {
        [
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": contentSecurityPolicy(domains: domains),
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            "Cache-Control": "no-store",
        ]
    }

    /// The page as the web view loads it. The SAME policy again as a `<meta>`, as the very
    /// first bytes of the document — ahead of the page's own doctype, comments and tags, so
    /// no markup of the page's can put it anywhere but first in `<head>` — less the
    /// directives a `<meta>` cannot carry. Then `<base target="_blank">`, so a plain link
    /// asks for a new window (which the host opens outside the app) instead of navigating
    /// the page away from its bridge, as `withBlankTarget` does in the console. The page's
    /// own `<html>` and `<head>` tags after this are merged by the parser, so its
    /// `<meta name="viewport">` and styles still apply.
    public static func preparedHTML(_ html: String, domains: [String]) -> String {
        let metaPolicy = contentSecurityPolicy(domains: domains)
            .split(separator: ";")
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.hasPrefix("sandbox") && !$0.hasPrefix("frame-ancestors") }
            .joined(separator: "; ")
            .replacingOccurrences(of: "\"", with: "&quot;")
        var body = html
        if let range = body.range(of: "^\\s*<!doctype[^>]*>", options: [.regularExpression, .caseInsensitive]) {
            body.removeSubrange(range)
        }
        return "<!doctype html><html><head><meta http-equiv=\"Content-Security-Policy\" content=\"\(metaPolicy)\"><base target=\"_blank\">" + body
    }

    /// May the web view go here? Only the one document the host loaded, and in-page moves
    /// to a fragment of it. Everything else is refused; an http(s) link the person tapped is
    /// offered to the browser instead (`externalLink`).
    public static func allowsNavigation(to url: URL?, document: URL, isMainFrame: Bool, isInitialLoad: Bool) -> Bool {
        guard let url, isMainFrame else { return false }
        if url == document { return isInitialLoad }
        return isSameDocument(url, document)
    }

    /// `url` is `document` with a fragment: an in-page anchor.
    public static func isSameDocument(_ url: URL?, _ document: URL) -> Bool {
        guard let url, url.fragment != nil,
              var components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        else { return false }
        components.fragment = nil
        return components.url == document
    }

    /// A link the page asked to open, if it may be opened outside the app: http(s) only.
    public static func externalLink(_ raw: String?) -> URL? {
        guard let raw, let url = URL(string: raw), let scheme = url.scheme?.lowercased(),
              scheme == "https" || scheme == "http", url.host != nil
        else { return nil }
        return url
    }

    /// `good-eggs__search` → (`good-eggs`, `search`). strad namespaces every tool name
    /// with its slug and a double underscore (`denamespace` in `src/gateway/adapters/types.ts`).
    public static func denamespace(_ name: String) -> (slug: String, tool: String)? {
        guard let range = name.range(of: "__"), range.lowerBound != name.startIndex else { return nil }
        let tool = String(name[range.upperBound...])
        guard !tool.isEmpty else { return nil }
        return (String(name[..<range.lowerBound]), tool)
    }
}

/// A server's app, found and read.
public struct MCPApp: Hashable, Sendable {
    public var slug: String
    public var uri: String
    public var html: String
    public var domains: [String]
    /// The bare name of the tool that declares this UI, when one does.
    public var tool: String?
    /// Whether that tool is annotated `readOnlyHint: true`.
    public var toolReadOnly: Bool
    /// What the app calls itself, for the title bar: the `title` its `ui://` resource is
    /// listed with. Never the declaring tool's title, which names an ACTION ("Get a day"),
    /// not the app.
    public var title: String?
    /// What the declaring tool calls itself. Only kept to recognise a tile named after it by
    /// an earlier build's picker (`isDerivedTitle`).
    public var toolTitle: String?

    public init(slug: String, uri: String, html: String, domains: [String] = [], tool: String? = nil, toolReadOnly: Bool = false, title: String? = nil, toolTitle: String? = nil) {
        self.slug = slug
        self.uri = uri
        self.html = html
        self.domains = domains
        self.tool = tool
        self.toolReadOnly = toolReadOnly
        self.title = title
        self.toolTitle = toolTitle
    }

    /// Whether a tile's title is one the app derived rather than one a person chose: the
    /// slug (a tile added by slug, or a default), or the declaring tool's title (what the
    /// picker named a tile before it read the resource's). Such a tile shows, and is
    /// renamed to, `title`. A person who typed exactly one of those two is indistinguishable
    /// from neither, and gets the app's name too.
    public func isDerivedTitle(_ tileTitle: String) -> Bool {
        tileTitle == slug || (toolTitle != nil && tileTitle == toolTitle)
    }

    /// The tool the host may call on open: the declaring tool, only when it says it changes
    /// nothing (`autoTool` in the console). A declaring tool that writes waits for the page.
    public var openingTool: String? {
        toolReadOnly ? tool : nil
    }

    /// Find and read the app, the way the spec finds one (SEP-1865 "Resource Discovery"):
    /// a TOOL whose `_meta.ui.resourceUri` names it, read with `resources/read`. A server
    /// that lists an app resource no tool points at is still rendered, without an opening
    /// call. `uri` narrows the choice when a server ships several. The console's `loadApp`.
    public static func load(slug: String, from caller: MCPCaller, uri: String? = nil) async throws -> MCPApp {
        let tools = try await caller.listTools()
        let declaring = tools.first { tool in
            guard let declared = AppHost.toolResourceURI(tool.meta) else { return false }
            return uri == nil || declared == uri
        }
        var target = declaring.flatMap { AppHost.toolResourceURI($0.meta) } ?? uri
        var listedMeta: JSONValue?
        var listedTitle: String?
        if target == nil {
            let listed = try await caller.listResources()
            guard let entry = listed.first(where: { $0.mimeType == AppHost.mimeType }) else {
                throw StradError.noApp(slug: slug)
            }
            target = entry.uri
            listedMeta = entry.meta
            listedTitle = entry.title
        } else if let target {
            // The app's name is on its listing, so read it; a listing that fails costs the
            // name, not the app.
            listedTitle = (try? await caller.listResources())?.first { $0.uri == target }?.title
        }
        guard let target else { throw StradError.noApp(slug: slug) }
        for content in try await caller.readResource(uri: target) {
            guard content.uri == target, let text = content.text else { continue }
            if let mime = content.mimeType, mime != AppHost.mimeType { continue }
            let parsed = declaring.flatMap { AppHost.denamespace($0.name) }
            let ownTool = parsed.flatMap { $0.slug == slug ? $0.tool : nil }
            return MCPApp(
                slug: slug,
                uri: target,
                html: text,
                domains: AppHost.declaredDomains([listedMeta, content.meta]),
                tool: ownTool,
                toolReadOnly: declaring?.readOnly == true,
                title: listedTitle,
                toolTitle: declaring?.title
            )
        }
        throw StradError.noApp(slug: slug)
    }
}

/// An app the picker can offer: a slug whose tools declare a `ui://` page.
public struct DiscoveredApp: Hashable, Sendable, Identifiable {
    public var slug: String
    public var title: String?
    public var id: String { slug }

    public init(slug: String, title: String? = nil) {
        self.slug = slug
        self.title = title
    }

    /// Every slug in a `tools/list` over bare `/mcp` — every slug the grant reaches — that
    /// has a tool declaring an app, once each, in slug order. An app is titled by the
    /// `title` of the `ui://` resource its tool names, from `resources` (a `resources/list`
    /// over the same `/mcp`), and by nothing when it has none — the picker then shows the
    /// slug. Not by the tool's title: that names an action ("Get a day"), not the app.
    public static func from(tools: [MCPTool], resources: [MCPResource] = []) -> [DiscoveredApp] {
        var bySlug: [String: DiscoveredApp] = [:]
        for tool in tools {
            guard let uri = AppHost.toolResourceURI(tool.meta) else { continue }
            guard let parsed = AppHost.denamespace(tool.name), Tile.isValidSlug(parsed.slug) else { continue }
            let title = resources.first { $0.uri == uri && $0.title != nil }?.title
            if let known = bySlug[parsed.slug] {
                if known.title == nil, let title { bySlug[parsed.slug]?.title = title }
            } else {
                bySlug[parsed.slug] = DiscoveredApp(slug: parsed.slug, title: title)
            }
        }
        return bySlug.values.sorted { $0.slug < $1.slug }
    }
}
