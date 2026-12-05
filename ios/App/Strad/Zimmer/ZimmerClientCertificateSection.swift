import StradKit
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Settings → Zimmer client certificate: whether one is installed, its name and expiry, and
/// what a person does with it — make a request for the CA, install the certificate it
/// signs, renew, import a .p12 for testing, remove.
///
/// Zimmer's `/mcp` is reached on its own host, where Cloudflare's edge admits this phone only
/// by a certificate Cloudflare's managed CA signed for it, so a stolen Zimmer token is useless
/// without the phone. The rules are StradKit's
/// (`ClientCertificateProfile`, `CertificateSigningRequest`, `X509Certificate`,
/// `ClientCertificateEnrollment`), tested on Linux; the Keychain and the Secure Enclave are
/// `StradPlatform`'s.
struct ZimmerClientCertificateSection: View {
    @ObservedObject private var zimmer = ZimmerModel.shared
    @AppStorage("zimmer.clientCertificate.person") private var person = ""
    /// iOS 16 and later report "iPhone" as every phone's name without an entitlement this
    /// app does not hold, so a generic name starts the field empty for the person to fill.
    @State private var device = Self.defaultDevice
    @State private var request: String?
    @State private var message: String?
    @State private var failure: String?
    @State private var importing = false
    @State private var importKind = ImportKind.certificate
    @State private var pkcs12: Data?
    @State private var pkcs12Password = ""
    @State private var confirmingRemove = false

    private enum ImportKind { case certificate, pkcs12 }

    /// The name a new request is made under: a renewal keeps the installed certificate's person
    /// and device under this month, a new label (the edge pins by label).
    private var commonName: String? {
        if let installed = zimmer.certificateState.installed?.commonName,
           let renewal = ClientCertificateProfile.renewalCommonName(of: installed, date: Date()) {
            return renewal
        }
        return ClientCertificateProfile.commonName(person: person, device: device, date: Date())
    }

    var body: some View {
        Section {
            status
            if zimmer.certificateState.installed == nil {
                TextField("Your name, like alex", text: $person)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("client-cert-person")
                TextField("This device, like iphone-16", text: $device)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("client-cert-device")
            }
            if let commonName {
                LabeledContent("Request name", value: commonName)
                    .font(.footnote)
                    .accessibilityIdentifier("client-cert-request-name")
                LabeledContent("Label", value: ClientCertificateProfile.label(of: commonName))
                    .font(.footnote)
                    .accessibilityIdentifier("client-cert-request-label")
            }
            Button(zimmer.certificateState.installed == nil ? "Generate certificate request" : "Renew: generate a new request", action: generate)
                .disabled(commonName == nil)
                .accessibilityIdentifier("client-cert-generate")
            if let request {
                Text(request)
                    .font(.caption2.monospaced())
                    .lineLimit(4)
                    .textSelection(.enabled)
                    .accessibilityIdentifier("client-cert-request")
                ShareLink(item: request, subject: Text("Certificate request, label \(commonName.map(ClientCertificateProfile.label(of:)) ?? "")")) {
                    Label("Share request", systemImage: "square.and.arrow.up")
                }
                .accessibilityIdentifier("client-cert-share")
                Button {
                    UIPasteboard.general.string = request
                    show("Request copied.")
                } label: { Label("Copy request", systemImage: "doc.on.doc") }
                    .accessibilityIdentifier("client-cert-copy")
            }
            if zimmer.certificateState.pendingCommonName != nil {
                Button("Paste signed certificate", action: paste)
                    .accessibilityIdentifier("client-cert-paste")
                Button("Open signed certificate (.pem, .crt)…") { startImport(.certificate) }
                    .accessibilityIdentifier("client-cert-import")
            }
            Button("Import .p12 for testing…") { startImport(.pkcs12) }
                .accessibilityIdentifier("client-cert-import-p12")
            if pkcs12 != nil {
                SecureField(".p12 password", text: $pkcs12Password)
                    .accessibilityIdentifier("client-cert-p12-password")
                Button("Install .p12", action: installPKCS12)
                    .accessibilityIdentifier("client-cert-p12-install")
            }
            if !zimmer.certificateState.isEmpty {
                Button("Remove certificates and keys", role: .destructive) { confirmingRemove = true }
                    .accessibilityIdentifier("client-cert-remove")
            }
            if let message { Text(message).font(.footnote).foregroundStyle(.secondary) }
            if let failure { Text(failure).font(.footnote).foregroundStyle(.red).accessibilityIdentifier("client-cert-error") }
        } header: {
            Text("Zimmer client certificate")
        } footer: {
            Text("Zimmer's MCP endpoint is behind Cloudflare's edge, which admits this phone only by a certificate Cloudflare's CA signed for it. Each request makes a key in this phone's Secure Enclave that never leaves it. Share the request with whoever enrols phones, then paste or open the certificate that comes back. Only Zimmer's own hosts are ever shown it.")
        }
        .onAppear { zimmer.refreshCertificateState() }
        // `importKind` is never cleared by the picker closing, so the result goes where the
        // button that opened it said.
        .fileImporter(
            isPresented: $importing,
            allowedContentTypes: importKind == .pkcs12 ? [.pkcs12] : Self.certificateTypes
        ) { result in
            switch result {
            case let .success(url):
                guard let data = read(url) else { return }
                if importKind == .pkcs12 {
                    pkcs12 = data
                    show("Enter the .p12's password, then install it.")
                } else {
                    install(data)
                }
            case let .failure(error):
                fail(error.localizedDescription)
            }
        }
        .confirmationDialog("Remove this phone's Zimmer certificates?", isPresented: $confirmingRemove, titleVisibility: .visible) {
            Button("Remove", role: .destructive) {
                zimmer.removeCertificate()
                request = nil
                show("Removed. The keys are gone, so the next request needs a new certificate.")
            }
        } message: {
            Text("The keys are deleted and cannot be recovered. Zimmer's edge will turn this phone away until a new certificate is installed.")
        }
    }

    private static var defaultDevice: String {
        let folded = ClientCertificateProfile.fold(UIDevice.current.name)
        return ["iphone", "ipad", "ipod-touch"].contains(folded) ? "" : folded
    }

    private func startImport(_ kind: ImportKind) {
        importKind = kind
        importing = true
    }

    private static let certificateTypes: [UTType] = [
        UTType(filenameExtension: "pem"), UTType(filenameExtension: "crt"), .x509Certificate,
    ].compactMap { $0 }

    @ViewBuilder private var status: some View {
        let state = zimmer.certificateState
        if let certificate = state.installed {
            let now = Date()
            let expired = certificate.isExpired(at: now)
            let soon = certificate.expiresSoon(at: now)
            Label(
                expired ? "Certificate expired" : soon ? "Certificate expires soon" : "Certificate installed",
                systemImage: expired || soon ? "exclamationmark.triangle" : "checkmark.seal"
            )
            .foregroundStyle(expired ? Color.red : soon ? Color.orange : Color.green)
            .accessibilityIdentifier("client-cert-status")
            LabeledContent("Name", value: certificate.commonName ?? "none")
                .accessibilityIdentifier("client-cert-cn")
            LabeledContent("Expires", value: certificate.notAfter.formatted(date: .abbreviated, time: .shortened))
                .foregroundStyle(expired ? Color.red : soon ? Color.orange : Color.primary)
                .accessibilityIdentifier("client-cert-expiry")
            if soon {
                Text("Renew it now: generate a new request, have the CA sign it, and install the result. This one keeps working until then.")
                    .font(.footnote).foregroundStyle(.orange)
                    .accessibilityIdentifier("client-cert-renew-warning")
            }
            if let issuer = certificate.issuer { LabeledContent("Issued by", value: issuer) }
            LabeledContent("Key", value: certificate.source == .secureEnclave ? "Secure Enclave, this phone only" : "Imported .p12 (testing)")
        } else if state.pendingCommonName == nil {
            Label("No certificate", systemImage: "xmark.seal").foregroundStyle(.secondary)
                .accessibilityIdentifier("client-cert-status")
        }
        if let pending = state.pendingCommonName {
            Label("Request made for \(pending). Waiting for the signed certificate", systemImage: "hourglass")
                .accessibilityIdentifier("client-cert-pending")
        }
    }

    private func generate() {
        guard let commonName else { return }
        do {
            request = try zimmer.certificateRequest(commonName: commonName)
            show("Request made. Share it with the CA, or copy it.")
        } catch {
            fail(error)
        }
    }

    private func paste() {
        guard let text = UIPasteboard.general.string, !text.isEmpty else {
            fail("The clipboard has no text. Copy the PEM certificate the CA returned first.")
            return
        }
        install(Data(text.utf8))
    }

    private func install(_ data: Data) {
        do {
            try zimmer.installCertificate(data)
            request = nil
            show("Installed. Calls to Zimmer now present it.")
        } catch {
            fail(error)
        }
    }

    private func installPKCS12() {
        guard let pkcs12 else { return }
        do {
            try zimmer.importPKCS12(pkcs12, password: pkcs12Password)
            self.pkcs12 = nil
            pkcs12Password = ""
            request = nil
            show("Installed from the .p12. Calls to Zimmer now present it.")
        } catch {
            fail(error)
        }
    }

    private func read(_ url: URL) -> Data? {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        do {
            return try Data(contentsOf: url)
        } catch {
            fail(error.localizedDescription)
            return nil
        }
    }

    private func show(_ text: String) {
        message = text
        failure = nil
    }

    private func fail(_ error: Error) {
        fail((error as? ClientCertificateError)?.description ?? error.localizedDescription)
    }

    private func fail(_ text: String) {
        failure = text
        message = nil
    }
}
