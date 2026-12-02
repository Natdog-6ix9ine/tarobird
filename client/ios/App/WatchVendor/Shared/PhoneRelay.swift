import Foundation
import WatchConnectivity
import Combine
import TaroBirdWatchCore

/// Embed in the existing iOS app. All authority stays in its authenticated client.
@MainActor
final class PhoneRelay: NSObject, ObservableObject, WCSessionDelegate {
    static let shared = PhoneRelay()
    @Published private(set) var reachable = false
    @Published private(set) var installed = false
    @Published private(set) var snapshot: WatchSnapshot?
    @Published private(set) var errorMessage: String?
    private(set) var lastWatchContactAt: Date?
    var handle: ((WatchCommand) async throws -> Receipt)?
    private var busy = Set<String>()
    private var busyQuestions = Set<String>()
    private var earlyReceipts: [String: Receipt] = [:]
    private var records: [Record] = []
    private struct Record: Codable { var command: WatchCommand; var receipt: Receipt }
    private struct Saved: Codable { var snapshot: WatchSnapshot?; var records: [Record] }
    private let file = "phone-watch-relay-v1.json"
    private var restored = false

    override private init() {
        super.init()
        try? restore()
        if WCSession.isSupported() { WCSession.default.delegate = self; WCSession.default.activate() }
    }

    /// A locked or damaged cache must never be replaced by an empty receipt journal.
    private func restore() throws {
        guard !restored else { return }
        do {
            let saved = try LocalStore.read(Saved.self, name: file)
            snapshot = saved?.snapshot
            if let snapshot, Date().timeIntervalSince(snapshot.generatedAt) >= Wire.retention { self.snapshot = nil }
            records = (saved?.records ?? []).filter { Date().timeIntervalSince($0.command.createdAt) < Wire.retention }
            restored = true; errorMessage = nil
        } catch { errorMessage = "relay_cache_unavailable"; throw error }
    }

    private func revision() -> Int {
        // Millisecond time survives process reinstall; stored revision prevents same-millisecond collisions.
        max((snapshot?.revision ?? 0) + 1, Int(Date().timeIntervalSince1970 * 1000))
    }

    func publish(_ value: WatchSnapshot) throws {
        try restore()
        var next = value; next.revision = revision(); next.generatedAt = Date()
        let reset = next.scope != snapshot?.scope || !next.enabled
        var nextRecords = reset ? [] : records
        next.receipts = mergeRecoveredReceipts(existing: (reset ? [] : snapshot?.receipts ?? []) + nextRecords.map(\.receipt), recovered: value.receipts, scope: next.scope)
        for index in nextRecords.indices {
            if let restored = next.receipts.first(where: { $0.id == nextRecords[index].command.id }) {
                nextRecords[index].receipt = restored
            }
        }
        if !next.enabled { next.conversations = []; next.questions = []; next.receipts = [] }
        try next.validate()
        try LocalStore.write(Saved(snapshot: next, records: nextRecords), name: file)
        records = nextRecords
        if reset { busy.removeAll(); busyQuestions.removeAll(); earlyReceipts.removeAll() }
        snapshot = next
        transmit()
    }

    func disable() throws {
        handle = nil
        try publish(WatchSnapshot(scope: "disabled_" + UUID().uuidString, revision: 0, generatedAt: Date(),
                                  enabled: false, hostOnline: false, conversations: []))
    }

    /// Detach a reloading WebView without revoking its authorized scope.
    func suspend() throws {
        handle = nil
        try restore()
        if var value = snapshot { value.hostOnline = false; try publish(value) }
    }

    /// Only call after the existing Host's acknowledgement/rejection has been observed.
    func acknowledge(_ receipt: Receipt) throws {
        guard receipt.scope == snapshot?.scope,
              [.delivered, .rejected].contains(receipt.state) else { return }
        guard let i = records.firstIndex(where: { $0.command.id == receipt.id }) else {
            if busy.contains(receipt.id), earlyReceipts[receipt.id] == nil { earlyReceipts[receipt.id] = receipt }
            return
        }
        guard !records[i].receipt.state.terminal else { return }
        let old = records; records[i].receipt = receipt
        do { if let snapshot { try publish(snapshot) } }
        catch { records = old; throw error }
    }

    private func transmit() {
        guard WCSession.default.activationState == .activated else { return }
        installed = WCSession.default.isPaired && WCSession.default.isWatchAppInstalled
        reachable = WCSession.default.isReachable
        guard installed, let snapshot else { return }
        do { try WCSession.default.updateApplicationContext(["snapshot": try Wire.encode(snapshot)]) }
        catch { errorMessage = "watch_sync_unavailable" }
    }

    private func process(_ data: Data) async throws -> Receipt {
        guard let current = snapshot, current.enabled, let handle else { throw ContractError.unavailable }
        let command = try Wire.decode(WatchCommand.self, from: data)
        try command.validate(scope: current.scope)
        guard let conversation = current.conversations.first(where: { $0.id == command.conversationId }),
              command.kind == .handoff || command.kind == .markRead || conversation.canSend else { throw ContractError.unavailable }
        if let old = records.first(where: { $0.command.id == command.id }) {
            guard old.command == command else { throw ContractError.invalid }
            return old.receipt
        }
        guard !busy.contains(command.id) else { throw ContractError.unavailable }
        let questionKey = command.questionId.map { command.scope + ":" + $0 }
        if let question = command.questionId, let questionKey {
            guard !busyQuestions.contains(questionKey) else { throw ContractError.unavailable }
            if records.contains(where: { $0.command.questionId == question && [.phoneAccepted, .delivered].contains($0.receipt.state) }) {
                return Receipt(id: command.id, scope: command.scope, state: .rejected)
            }
            busyQuestions.insert(questionKey)
        }
        busy.insert(command.id); defer {
            busy.remove(command.id); earlyReceipts.removeValue(forKey: command.id)
            if let questionKey { busyQuestions.remove(questionKey) }
        }
        var receipt = try await handle(command)
        guard snapshot?.scope == command.scope, snapshot?.enabled == true else { throw ContractError.scopeChanged }
        guard receipt.id == command.id, receipt.scope == command.scope,
              [.phoneAccepted, .delivered, .rejected].contains(receipt.state) else { throw ContractError.invalid }
        if let early = earlyReceipts[command.id], early.scope == command.scope { receipt = early }
        if let recovered = snapshot?.receipts.first(where: { $0.id == command.id && $0.scope == command.scope && $0.state.terminal }) { receipt = recovered }
        if command.kind == .sendMessage || command.kind == .answerQuestion {
            let old = records
            records.removeAll { Date().timeIntervalSince($0.command.createdAt) >= Wire.retention }
            records.append(Record(command: command, receipt: receipt)); records = Array(records.suffix(64))
            do { if let snapshot { try publish(snapshot) } }
            catch { records = old; throw error }
        }
        return receipt
    }

    nonisolated func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
        Task { @MainActor [weak self] in self?.transmit() }
    }
    nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
        Task { @MainActor [weak self] in self?.reachable = session.isReachable; self?.installed = session.isWatchAppInstalled }
    }
    nonisolated func sessionWatchStateDidChange(_ session: WCSession) {
        Task { @MainActor [weak self] in self?.transmit() }
    }
    nonisolated func sessionDidBecomeInactive(_ session: WCSession) {}
    nonisolated func sessionDidDeactivate(_ session: WCSession) {
        Task { @MainActor [weak self] in self?.lastWatchContactAt = nil; session.activate() }
    }
    nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any], replyHandler: @escaping ([String: Any]) -> Void) {
        let data = message["command"] as? Data
        let isRefresh = message["request"] as? String == "snapshot"
        Task { @MainActor [weak self] in
            guard let self else { replyHandler(["error": "unavailable"]); return }
            self.lastWatchContactAt = Date()
            do {
                if isRefresh, let snapshot = self.snapshot {
                    replyHandler(["snapshot": try Wire.encode(snapshot)])
                } else if let data {
                    replyHandler(["receipt": try Wire.encode(try await self.process(data))])
                } else { replyHandler(["error": "unavailable"]) }
            } catch { replyHandler(["error": "unavailable"]) }
        }
    }
}
