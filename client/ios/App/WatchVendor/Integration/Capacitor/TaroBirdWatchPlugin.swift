import Capacitor
import Foundation
import TaroBirdWatchCore
import WatchConnectivity

/// Register on the trusted TaroBird bridge only. Never expose to plugin WebViews.
@objc(TaroBirdWatchPlugin)
public final class TaroBirdWatchPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "TaroBirdWatchPlugin"
    public let jsName = "TaroBirdWatch"
    public let pluginMethods: [CAPPluginMethod] = ["status", "publish", "complete", "acknowledge", "disable", "suspend"].map {
        CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise)
    }
    private struct Pending {
        let token: UUID
        let continuation: CheckedContinuation<Receipt, Error>
    }
    private var pending: [String: Pending] = [:]

    @objc func status(_ call: CAPPluginCall) {
        Task { @MainActor in
            _ = PhoneRelay.shared
            guard WCSession.isSupported() else { call.resolve(["supported": false]); return }
            let session = WCSession.default
            call.resolve(["supported": true, "activated": session.activationState == .activated,
                          "paired": session.isPaired, "installed": session.isWatchAppInstalled,
                          "reachable": session.isReachable,
                          "lastWatchContactAt": PhoneRelay.shared.lastWatchContactAt.map { $0.timeIntervalSince1970 * 1000 } ?? 0])
        }
    }

    @objc func publish(_ call: CAPPluginCall) {
        Task { @MainActor [self] in
            do {
                guard let json = call.getString("json"), let data = json.data(using: .utf8) else { throw ContractError.invalid }
                let snapshot = try Wire.decode(WatchSnapshot.self, from: data)
                try PhoneRelay.shared.publish(snapshot)
                PhoneRelay.shared.handle = { [weak self] command in
                    guard let self else { throw ContractError.unavailable }
                    return try await self.dispatch(command)
                }
                call.resolve()
            } catch { call.reject("watch_snapshot_invalid") }
        }
    }

    @MainActor private func dispatch(_ command: WatchCommand) async throws -> Receipt {
        let data = try Wire.encode(command)
        guard let json = String(data: data, encoding: .utf8) else { throw ContractError.invalid }
        return try await withCheckedThrowingContinuation { continuation in
            guard pending[command.id] == nil else { continuation.resume(throwing: ContractError.unavailable); return }
            let token = UUID()
            pending[command.id] = Pending(token: token, continuation: continuation)
            notifyListeners("command", data: ["json": json, "token": token.uuidString])
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 8_000_000_000)
                guard let self, self.pending[command.id]?.token == token else { return }
                self.pending.removeValue(forKey: command.id)?.continuation.resume(throwing: ContractError.unavailable)
            }
        }
    }

    @objc func complete(_ call: CAPPluginCall) {
        Task { @MainActor in
            guard let id = call.getString("id"), let token = call.getString("token"),
                  let operation = pending[id], operation.token.uuidString == token else {
                call.reject("watch_command_expired"); return
            }
            pending.removeValue(forKey: id)
            let continuation = operation.continuation
            if let json = call.getString("json"), let data = json.data(using: .utf8),
               let receipt = try? Wire.decode(Receipt.self, from: data), receipt.id == id {
                continuation.resume(returning: receipt)
            } else { continuation.resume(throwing: ContractError.unavailable) }
            call.resolve()
        }
    }

    @objc func acknowledge(_ call: CAPPluginCall) {
        Task { @MainActor in
            do {
                guard let json = call.getString("json"), let data = json.data(using: .utf8) else { throw ContractError.invalid }
                try PhoneRelay.shared.acknowledge(Wire.decode(Receipt.self, from: data))
                call.resolve()
            } catch { call.reject("watch_receipt_invalid") }
        }
    }

    @objc func disable(_ call: CAPPluginCall) {
        Task { @MainActor in
            let callbacks = pending.values; pending.removeAll()
            callbacks.forEach { $0.continuation.resume(throwing: ContractError.unavailable) }
            do { try PhoneRelay.shared.disable(); call.resolve() }
            catch { call.reject("watch_disable_failed") }
        }
    }

    @objc func suspend(_ call: CAPPluginCall) {
        Task { @MainActor in
            let callbacks = pending.values; pending.removeAll()
            callbacks.forEach { $0.continuation.resume(throwing: ContractError.unavailable) }
            do { try PhoneRelay.shared.suspend(); call.resolve() }
            catch { call.reject("watch_suspend_failed") }
        }
    }
}
