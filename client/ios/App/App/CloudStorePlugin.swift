import Capacitor
import RevenueCat
import StoreKit
import UIKit

@MainActor
private final class CloudStoreState {
    static let shared = CloudStoreState()
    private static let store = "app_store"
    private var busy = false
    private var generation: UInt64 = 0
    private var bound: String?
    private var boundAccessToken: String?
    private var configuredKey: String?
    private var catalog: [String: RevenueCat.Package] = [:]

    func clear() {
        generation &+= 1
        dropBinding()
        // RevenueCat logOut creates an anonymous customer. Keep the SDK's
        // original identity during a pending StoreKit sheet and close our gate.
    }

    func bind(_ call: CAPPluginCall) {
        guard let token = call.getString("accessToken"), CloudNative.tokenValid(token) else {
            call.reject("cloud_invalid_input")
            return
        }
        guard let revision = begin(call, requiresAccount: false) else { return }
        dropBinding()
        Task {
            do {
                let receipt = try await CloudNative.request("/v1/billing/mobile?store=" + Self.store, token: token)
                guard generation == revision else { _ = finish(call, revision); return }
                guard receipt.status == 200, let config = receipt.body as? [String: Any],
                      let appUserId = config["appUserId"] as? String, UUID(uuidString: appUserId) != nil,
                      let key = config["apiKey"] as? String,
                      key.range(of: #"\Aappl_[A-Za-z0-9_]{8,160}\z"#, options: .regularExpression) != nil,
                      configuredKey == nil || configuredKey == key
                else { if finish(call, revision) { call.reject("cloud_store_unavailable") }; return }

                if !Purchases.isConfigured {
                    Purchases.configure(with: RevenueCat.Configuration.builder(withAPIKey: key)
                        .with(appUserID: appUserId)
                        .with(showStoreMessagesAutomatically: false)
                        .with(automaticDeviceIdentifierCollectionEnabled: false)
                        .build())
                    configuredKey = key
                }
                if Purchases.shared.appUserID != appUserId { _ = try await Purchases.shared.logIn(appUserId) }
                guard finish(call, revision) else { return }
                guard Purchases.shared.appUserID == appUserId else { call.reject("cloud_store_session_changed"); return }
                bound = appUserId
                boundAccessToken = token
                call.resolve(["store": Self.store, "appUserId": appUserId])
            } catch {
                if finish(call, revision) { call.reject("cloud_store_failed") }
            }
        }
    }

    func offerings(_ call: CAPPluginCall) {
        guard let revision = begin(call, requiresAccount: true) else { return }
        catalog.removeAll()
        Task {
            do {
                let offerings = try await Purchases.shared.offerings()
                guard finish(call, revision) else { return }
                var packages: [[String: String]] = []
                for item in offerings.current?.availablePackages ?? [] {
                    let product = item.storeProduct
                    guard product.productType == .autoRenewableSubscription, catalog[item.identifier] == nil,
                          let period = product.subscriptionPeriod, let unit = Self.periodUnit(period.unit)
                    else { continue }
                    catalog[item.identifier] = item
                    packages.append(["id": item.identifier, "productId": product.productIdentifier,
                                     "title": product.localizedTitle, "price": product.localizedPriceString,
                                     "period": "P\(period.value)\(unit)"])
                }
                call.resolve(["packages": packages])
            } catch {
                if finish(call, revision) { call.reject("cloud_store_failed") }
            }
        }
    }

    func purchase(_ call: CAPPluginCall) {
        guard let revision = begin(call, requiresAccount: true) else { return }
        guard let packageId = call.getString("packageId"), let item = catalog[packageId],
              let rawCheckoutId = call.getString("checkoutId"), let checkoutId = UUID(uuidString: rawCheckoutId),
              let token = boundAccessToken else {
            if finish(call, revision) { call.reject("cloud_store_package_not_found") }
            return
        }
        Task {
            guard await verifyBinding(call, revision) else { return }
            do {
                let path = "/v1/me/subscription/checkout/" + checkoutId.uuidString.lowercased() + "/start"
                let permit = try await CloudNative.request(path, method: "POST", body: ["store": Self.store], token: token)
                guard generation == revision else { _ = finish(call, revision); return }
                guard permit.status == 204 else {
                    if finish(call, revision) { call.reject("cloud_store_checkout_unavailable") }
                    return
                }
            } catch {
                if finish(call, revision) { CloudNative.reject(call, error: error) }
                return
            }
            do {
                let result = try await Purchases.shared.purchase(package: item)
                if finish(call, revision) {
                    call.resolve(["status": result.userCancelled ? "cancelled" : result.transaction == nil ? "pending" : "submitted"])
                }
            } catch {
                guard finish(call, revision) else { return }
                switch (error as NSError).asErrorCode {
                case .purchaseCancelledError: call.resolve(["status": "cancelled"])
                case .paymentPendingError: call.resolve(["status": "pending", "paymentPending": true])
                default: call.reject("cloud_store_failed")
                }
            }
        }
    }

    func restore(_ call: CAPPluginCall) {
        guard let revision = begin(call, requiresAccount: true) else { return }
        Task {
            guard await verifyBinding(call, revision) else { return }
            do {
                _ = try await Purchases.shared.restorePurchases()
                if finish(call, revision) { call.resolve(["status": "submitted"]) }
            } catch {
                if finish(call, revision) { call.reject("cloud_store_failed") }
            }
        }
    }

    private func verifyBinding(_ call: CAPPluginCall, _ revision: UInt64) async -> Bool {
        guard let accessToken = boundAccessToken else {
            if finish(call, revision) { call.reject("cloud_store_sign_in_required") }
            return false
        }
        do {
            let receipt = try await CloudNative.request("/v1/billing/mobile?store=" + Self.store, token: accessToken)
            guard generation == revision else { _ = finish(call, revision); return false }
            guard receipt.status == 200, let config = receipt.body as? [String: Any],
                  config["appUserId"] as? String == bound, config["apiKey"] as? String == configuredKey else {
                dropBinding()
                if finish(call, revision) { call.reject("cloud_store_sign_in_required") }
                return false
            }
            return true
        } catch {
            if finish(call, revision) { CloudNative.reject(call, error: error) }
            return false
        }
    }

    private func dropBinding() {
        bound = nil
        boundAccessToken = nil
        catalog.removeAll()
    }

    private func begin(_ call: CAPPluginCall, requiresAccount: Bool) -> UInt64? {
        guard CloudNative.origin != nil else { call.reject("cloud_store_unavailable"); return nil }
        guard !busy else { call.reject("cloud_store_busy"); return nil }
        if requiresAccount {
            guard let bound, boundAccessToken != nil, Purchases.isConfigured, Purchases.shared.appUserID == bound
            else { call.reject("cloud_store_sign_in_required"); return nil }
        }
        busy = true
        return generation
    }

    private func finish(_ call: CAPPluginCall, _ revision: UInt64) -> Bool {
        busy = false
        guard generation == revision else { call.reject("cloud_store_session_changed"); return false }
        return true
    }

    private static func periodUnit(_ unit: RevenueCat.SubscriptionPeriod.Unit) -> String? {
        switch unit {
        case .day: return "D"
        case .week: return "W"
        case .month: return "M"
        case .year: return "Y"
        @unknown default: return nil
        }
    }
}

@objc(CloudStorePlugin)
public class CloudStorePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "CloudStorePlugin"
    public let jsName = "CloudStore"
    public let pluginMethods: [CAPPluginMethod] = ["capabilities", "bind", "offerings", "purchase", "restore", "clear", "manage"]
        .map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }

    @objc func capabilities(_ call: CAPPluginCall) {
        CloudNative.inApp(self, call) {
            call.resolve(["available": CloudNative.origin != nil, "store": "app_store"])
        }
    }
    @objc func bind(_ call: CAPPluginCall) { CloudNative.inApp(self, call) { CloudStoreState.shared.bind(call) } }
    @objc func offerings(_ call: CAPPluginCall) { CloudNative.inApp(self, call) { CloudStoreState.shared.offerings(call) } }
    @objc func purchase(_ call: CAPPluginCall) { CloudNative.inApp(self, call) { CloudStoreState.shared.purchase(call) } }
    @objc func restore(_ call: CAPPluginCall) { CloudNative.inApp(self, call) { CloudStoreState.shared.restore(call) } }

    @objc func clear(_ call: CAPPluginCall) {
        CloudNative.inApp(self, call) {
            CloudStoreState.shared.clear()
            call.resolve()
        }
    }

    @objc func manage(_ call: CAPPluginCall) {
        CloudNative.inApp(self, call) {
            guard CloudNative.origin != nil else { call.reject("cloud_store_unavailable"); return }
            guard let scene = UIApplication.shared.connectedScenes.first(where: { $0.activationState == .foregroundActive }) as? UIWindowScene
            else { call.reject("cloud_ui_unavailable"); return }
            Task {
                do { try await AppStore.showManageSubscriptions(in: scene); call.resolve() }
                catch { call.reject("cloud_store_failed") }
            }
        }
    }
}
