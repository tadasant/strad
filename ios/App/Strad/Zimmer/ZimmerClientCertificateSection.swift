import StradKit
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Settings → Zimmer client certificate: whether one is installed, its name and expiry, and
/// the four things a person does with it — make a request for the CA, install what the CA
/// signs, import a .p12 for testing, remove it.
///
/// Zimmer's `/mcp` is behind Cloudflare Access, which admits this phone by a certificate its
/// CA signed, so a stolen Zimmer token is useless without the phone. The logic is StradKit's
/// (`ClientCertificateProfile`, `CertificateSigningRequest`, `X509Certificate`), tested on
/// Linux; the Keychain and the Secure Enclave are `StradPlatform`'s.
struct ZimmerClientCertificateSection: View {
    @ObservedObject private var zimmer = ZimmerModel.shared
    @State private var commonName = ClientCertificateProfile.commonName(deviceName: UIDevice.current.name)
    @State private var request: String?
    @State private var message: String?
    @State private var failure: String?
    @State private var importing: ImportKind?
    @State private var pkcs12: Data?
    @State private var pkcs12Password = ""
    @State private var confirmingRemove = false

    private enum ImportKind { case certificate, pkcs12 }

    var body: some View {
        Section {
            status
            TextField("strad-ios-iphone", text: $commonName)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .accessibilityIdentifier("client-cert-common-name")
            Button("Generate certificate request", action: generate)
                .disabled(commonName.isEmpty)
                .accessibilityIdentifier("client-cert-generate")
            if let request {
                Text(request)
                    .font(.caption2.monospaced())
                    .lineLimit(4)
                    .textSelection(.enabled)
                    .accessibilityIdentifier("client-cert-request")
                ShareLink(item: request, subject: Text("Certificate request: \(commonName)")) {
                    Label("Share request", systemImage: "square.and.arrow.up")
                }
                .accessibilityIdentifier("client-cert-share")
                Button {
                    UIPasteboard.general.string = request
                    show("Request copied.")
                } label: { Label("Copy request", systemImage: "doc.on.doc") }
                    .accessibilityIdentifier("client-cert-copy")
            }
            if zimmer.certificateState != .none {
                Button("Import signed certificate…") { importing = .certificate }
                    .accessibilityIdentifier("client-cert-import")
                Button("Paste signed certificate", action: paste)
                    .accessibilityIdentifier("client-cert-paste")
            }
            Button("Import .p12 for testing…") { importing = .pkcs12 }
                .accessibilityIdentifier("client-cert-import-p12")
            if pkcs12 != nil {
                SecureField(".p12 password", text: $pkcs12Password)
                    .accessibilityIdentifier("client-cert-p12-password")
                Button("Install .p12", action: installPKCS12)
                    .accessibilityIdentifier("client-cert-p12-install")
            }
            if zimmer.certificateState != .none {
                Button("Remove certificate and key", role: .destructive) { confirmingRemove = true }
                    .accessibilityIdentifier("client-cert-remove")
            }
            if let message { Text(message).font(.footnote).foregroundStyle(.secondary) }
            if let failure { Text(failure).font(.footnote).foregroundStyle(.red).accessibilityIdentifier("client-cert-error") }
        } header: {
            Text("Zimmer client certificate")
        } footer: {
            Text(footer)
        }
        .onAppear { zimmer.refreshCertificateState() }
        .fileImporter(
            isPresented: Binding(get: { importing != nil }, set: { if !$0 { importing = nil } }),
            allowedContentTypes: importing == .pkcs12 ? [.pkcs12] : [.x509Certificate, .text, .data]
        ) { result in
            let kind = importing
            importing = nil
            switch result {
            case let .success(url):
                guard let data = read(url) else { return }
                if kind == .pkcs12 {
                    pkcs12 = data
                    show("Enter the .p12's password, then install it.")
                } else {
                    install(data)
                }
            case let .failure(error):
                fail(error.localizedDescription)
            }
        }
        .confirmationDialog("Remove this phone's Zimmer certificate?", isPresented: $confirmingRemove, titleVisibility: .visible) {
            Button("Remove", role: .destructive) {
                zimmer.removeCertificate()
                request = nil
                show("Removed. The Secure Enclave key is gone, so a new request needs a new certificate.")
            }
        } message: {
            Text("The key is deleted and cannot be recovered. Zimmer's edge will turn this phone away until a new certificate is installed.")
        }
    }

    @ViewBuilder private var status: some View {
        switch zimmer.certificateState {
        case .none:
            Label("No certificate", systemImage: "xmark.seal").foregroundStyle(.secondary)
                .accessibilityIdentifier("client-cert-status")
        case .awaitingCertificate:
            Label("Key made. Waiting for the signed certificate", systemImage: "hourglass")
                .accessibilityIdentifier("client-cert-status")
        case let .installed(certificate):
            let expired = certificate.isExpired(at: Date())
            Label(expired ? "Certificate expired" : "Certificate installed", systemImage: expired ? "exclamationmark.triangle" : "checkmark.seal")
                .foregroundStyle(expired ? .red : .green)
                .accessibilityIdentifier("client-cert-status")
            LabeledContent("Name", value: certificate.commonName ?? "none")
                .accessibilityIdentifier("client-cert-cn")
            LabeledContent("Expires", value: certificate.notAfter.formatted(date: .abbreviated, time: .shortened))
                .foregroundStyle(expired ? .red : .primary)
                .accessibilityIdentifier("client-cert-expiry")
            if let issuer = certificate.issuer { LabeledContent("Issued by", value: issuer) }
            LabeledContent("Key", value: certificate.source == .secureEnclave ? "Secure Enclave, this phone only" : "Imported .p12 (testing)")
        }
    }

    private var footer: String {
        let host = zimmer.baseURL?.host ?? "your Zimmer"
        return "Zimmer's MCP endpoint is behind Cloudflare Access, which admits this phone by a certificate its CA signed. The key is made in this phone's Secure Enclave and never leaves it. Send the request to the CA, then install the certificate it returns. Presented to \(host) only."
    }

    private func generate() {
        do {
            request = try zimmer.certificateRequest(commonName: commonName.trimmingCharacters(in: .whitespaces))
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
