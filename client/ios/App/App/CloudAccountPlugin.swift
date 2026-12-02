import Capacitor
import CryptoKit
import Foundation
import UIKit

enum CloudNative {
    static var origin: URL? {
        guard let value = Bundle.main.object(forInfoDictionaryKey: "TaroBirdCloudOrigin") as? String,
              var parts = URLComponents(string: value), parts.scheme == "https",
              let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil,
              parts.query == nil, parts.fragment == nil, parts.path.isEmpty || parts.path == "/"
        else { return nil }
        parts.host = host.lowercased()
        parts.path = ""
        if parts.port == 443 { parts.port = nil }
        return parts.url
    }

    static func tokenValid(_ token: String?) -> Bool {
        guard let token, token.hasPrefix("tb_device_") else { return false }
        let tail = token.utf8.dropFirst(10)
        return tail.count == 43 && base64Url(tail)
    }

    static func base64Url(_ bytes: some Sequence<UInt8>) -> Bool {
        bytes.allSatisfy { (48...57).contains($0) || (65...90).contains($0)
            || (97...122).contains($0) || $0 == 45 || $0 == 95 }
    }

    static func expiry(_ value: String) -> Date? {
        guard value.hasSuffix("Z") else { return nil }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = formatter.date(from: value) { return date }
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: value)
    }

    static func inApp(_ plugin: CAPPlugin, _ call: CAPPluginCall, _ work: @escaping @MainActor () -> Void) {
        DispatchQueue.main.async {
            guard let url = plugin.bridge?.webView?.url, url.scheme == "capacitor", url.host == "localhost", url.port == nil,
                  url.user == nil, url.password == nil else { call.reject("cloud_ui_unavailable"); return }
            work()
        }
    }

    private final class NoRedirect: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }

    private static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        configuration.httpShouldSetCookies = false
        configuration.timeoutIntervalForRequest = 12
        configuration.timeoutIntervalForResource = 12
        return URLSession(configuration: configuration, delegate: NoRedirect(), delegateQueue: nil)
    }()

    struct Receipt {
        let status: Int
        let body: Any
        let retryAfter: Int?
    }

    enum RequestError: Error {
        case unavailable, invalid
    }

    static func request(_ path: String, method: String = "GET", body: [String: Any]? = nil, token: String? = nil) async throws -> Receipt {
        guard let origin, let url = URL(string: path, relativeTo: origin)?.absoluteURL,
              url.scheme == origin.scheme, url.host == origin.host, url.port == origin.port else { throw RequestError.unavailable }
        // Each caller supplies a compiled-in route.
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        if let token { request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization") }
        if let body {
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (bytes, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse, !(300..<400).contains(http.statusCode) else { throw RequestError.invalid }
        var data = Data()
        for try await byte in bytes {
            guard data.count < 96 * 1024 else { throw RequestError.invalid }
            data.append(byte)
        }
        let body = data.isEmpty ? NSNull() : try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
        return Receipt(status: http.statusCode, body: body, retryAfter: http.value(forHTTPHeaderField: "Retry-After").flatMap(Int.init).flatMap {
            (0...999999).contains($0) ? $0 : nil
        })
    }

    static func reject(_ call: CAPPluginCall, error: Error) {
        switch error {
        case RequestError.unavailable: call.reject("cloud_unavailable")
        case RequestError.invalid, is DecodingError, is CocoaError: call.reject("cloud_invalid_response")
        default: call.reject("cloud_network_error")
        }
    }
}

private enum CloudSessionVault {
    // A separate, installation-bound slot in the app's native vault.
    private static var key: String? {
        guard let origin = CloudNative.origin else { return nil }
        return "cloud-session-v1-" + SHA256.hash(data: Data(origin.absoluteString.utf8))
            .map { String(format: "%02x", $0) }.joined()
    }
    enum Failure: Error { case unavailable }
    struct Saved: Codable {
        let accessToken: String
        let expiresAt: String

        var valid: Bool { CloudNative.tokenValid(accessToken) && (CloudNative.expiry(expiresAt) ?? .distantPast) > Date() }
    }

    static func load() -> Saved? {
        guard let key, let value = try? DeviceKeyStore().read(key, legacy: false) else { return nil }
        if let saved = try? JSONDecoder().decode(Saved.self, from: Data(value.utf8)), saved.valid { return saved }
        try? clear()
        return nil
    }

    static func save(_ saved: Saved) throws {
        guard let key else { throw Failure.unavailable }
        try DeviceKeyStore().write(key, value: String(decoding: JSONEncoder().encode(saved), as: UTF8.self))
    }

    static func clear() throws { if let key { try DeviceKeyStore().remove(key, legacy: false) } }
}

@objc(CloudAccountPlugin)
public class CloudAccountPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "CloudAccountPlugin"
    public let jsName = "CloudAccount"
    public let pluginMethods: [CAPPluginMethod] = ["capabilities", "openMemberSite", "request", "loadSession", "saveSession", "clearSession"]
        .map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }
    private static let vault = DispatchQueue(label: "com.tarobot.cloud-session")

    @objc func capabilities(_ call: CAPPluginCall) {
        CloudNative.inApp(self, call) { call.resolve(["available": CloudNative.origin != nil]) }
    }

    @objc func openMemberSite(_ call: CAPPluginCall) {
        CloudNative.inApp(self, call) {
            guard let origin = CloudNative.origin, var page = URLComponents(url: origin, resolvingAgainstBaseURL: false)
            else { call.reject("cloud_unavailable"); return }
            page.path = "/member/"
            if call.getBool("device") == true { page.queryItems = [URLQueryItem(name: "device", value: "1")] }
            guard let url = page.url else { call.reject("cloud_unavailable"); return }
            UIApplication.shared.open(url) { if $0 { call.resolve() } else { call.reject("cloud_browser_unavailable") } }
        }
    }

    @objc func request(_ call: CAPPluginCall) {
        CloudNative.inApp(self, call) {
            let operation = call.getString("operation") ?? ""
            let input = call.getObject("input") ?? [:]
            let path: String
            var method = "POST"
            var token: String?
            var body: [String: Any]?
            switch operation {
            case "start":
                path = "/v1/device-auth/start"
            case "poll":
                guard let id = input["id"] as? String, UUID(uuidString: id) != nil,
                      let code = input["deviceCode"] as? String, (16...192).contains(code.utf8.count),
                      CloudNative.base64Url(code.utf8)
                else { call.reject("cloud_invalid_input"); return }
                path = "/v1/device-auth/poll"
                body = ["id": id, "deviceCode": code]
            case "checkout", "cancelCheckout", "pendingCheckout":
                token = input["accessToken"] as? String
                guard CloudNative.tokenValid(token) else { call.reject("cloud_invalid_input"); return }
                if operation == "checkout" {
                    guard input["store"] as? String == "app_store" else { call.reject("cloud_invalid_input"); return }
                    path = "/v1/me/subscription/checkout"
                    body = ["store": "app_store"]
                } else {
                    guard let raw = input["checkoutId"] as? String, let id = UUID(uuidString: raw)
                    else { call.reject("cloud_invalid_input"); return }
                    path = "/v1/me/subscription/checkout/" + id.uuidString.lowercased() + (operation == "pendingCheckout" ? "/pending" : "")
                    let pending = operation == "pendingCheckout"
                    method = pending ? "POST" : "DELETE"
                }
            case "me", "refresh", "logout":
                token = input["accessToken"] as? String
                guard CloudNative.tokenValid(token) else { call.reject("cloud_invalid_input"); return }
                if operation == "me" {
                    path = "/v1/me"
                    method = "GET"
                } else {
                    path = operation == "refresh" ? "/v1/me/subscription/refresh" : "/v1/device-auth/logout"
                }
            default:
                call.reject("cloud_invalid_operation")
                return
            }
            Task {
                do {
                    let receipt = try await CloudNative.request(path, method: method, body: body, token: token)
                    var result: [String: Any] = ["status": receipt.status, "body": receipt.body]
                    if let delay = receipt.retryAfter { result["retryAfter"] = delay }
                    call.resolve(result)
                } catch { CloudNative.reject(call, error: error) }
            }
        }
    }

    @objc func loadSession(_ call: CAPPluginCall) {
        CloudNative.inApp(self, call) {
            Self.vault.async {
                var session: Any = NSNull()
                if let stored = CloudSessionVault.load() { session = ["accessToken": stored.accessToken, "expiresAt": stored.expiresAt] }
                call.resolve(["session": session])
            }
        }
    }

    @objc func saveSession(_ call: CAPPluginCall) {
        CloudNative.inApp(self, call) {
            guard let accessToken = call.getString("accessToken"), let expiresAt = call.getString("expiresAt")
            else { call.reject("cloud_invalid_input"); return }
            let saved = CloudSessionVault.Saved(accessToken: accessToken, expiresAt: expiresAt)
            guard saved.valid else { call.reject("cloud_invalid_input"); return }
            Self.vault.async {
                do { try CloudSessionVault.save(saved); call.resolve() }
                catch { call.reject("cloud_vault_failed") }
            }
        }
    }

    @objc func clearSession(_ call: CAPPluginCall) {
        CloudNative.inApp(self, call) {
            Self.vault.async {
                do { try CloudSessionVault.clear(); call.resolve() }
                catch { call.reject("cloud_vault_failed") }
            }
        }
    }
}
