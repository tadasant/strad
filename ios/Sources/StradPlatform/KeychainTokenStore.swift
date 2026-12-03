#if canImport(Security)
import Foundation
import Security
import StradKit
import os

/// strad's sign-in — the gateway, the registration and the OAuth tokens — as one JSON
/// generic-password item.
///
/// `AfterFirstUnlockThisDeviceOnly`: never restored onto another device from a backup, so a
/// refresh token is a credential of this phone and nothing else. The Zimmer app's
/// `KeychainTokenStore`, one item instead of one per deployment.
public final class KeychainTokenStore: TokenStore, @unchecked Sendable {
    private let service: String
    private let account: String
    private static let log = Logger(subsystem: "com.tadasant.strad", category: "signin")

    public init(service: String = "com.tadasant.strad", account: String = "strad.sign-in") {
        self.service = service
        self.account = account
    }

    public func load() -> StoredSignIn? {
        var query = baseQuery()
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data else {
            if status != errSecItemNotFound { Self.log.error("keychain read failed: \(status, privacy: .public)") }
            return nil
        }
        return try? JSONDecoder().decode(StoredSignIn.self, from: data)
    }

    public func save(_ signIn: StoredSignIn?) {
        SecItemDelete(baseQuery() as CFDictionary)
        guard let signIn, let data = try? JSONEncoder().encode(signIn) else { return }
        var item = baseQuery()
        item[kSecValueData as String] = data
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(item as CFDictionary, nil)
        if status != errSecSuccess { Self.log.error("keychain write failed: \(status, privacy: .public)") }
    }

    private func baseQuery() -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }
}
#else
// Present so the package builds where the Keychain does not exist (Linux CI).
enum StradPlatformUnavailable {}
#endif
