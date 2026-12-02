import SwiftUI
import WatchConnectivity
import WatchKit
import WidgetKit
import TaroBirdWatchCore

@MainActor
final class WatchStore: NSObject, ObservableObject, WCSessionDelegate {
    @Published private(set) var state = WatchState()
    @Published private(set) var reachable = false
    @Published private(set) var syncing = false
    @Published var notice: String?
    @Published var tab = 0
    @Published var hidePreview = true
    private var flight: String?
    private var active = false
    private var receiptRefresh: Task<Void, Never>?
    private var receiptRefreshID: UUID?
    private var lastRefresh = Date.distantPast
    private let file = "watch-state-v1.json"
    private var restored = false

    override init() {
        super.init()
#if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--ui-demo") {
            let preview = WatchPreview.snapshot
            _ = try? state.apply(preview)
            hidePreview = WatchPreview.screen == "private"
            reachable = WatchPreview.screen != "offline"
            if ["compose-review", "compose-dimmed"].contains(WatchPreview.screen) {
                try? state.saveDraft(L("帮我整理今天的安排", "Please organize my day"), conversationId: "demo_daily", scope: preview.scope)
            }
            if ["outbox", "outbox-dimmed"].contains(WatchPreview.screen) {
                for (index, delivery) in [DeliveryState.delivered, .phoneAccepted, .queued].enumerated() {
                    let command = WatchCommand(id: "demo_outbox_\(index)", scope: preview.scope, kind: .sendMessage,
                                               conversationId: "demo_daily", text: L("帮我整理今天的安排", "Please organize my day"))
                    try? state.outbox.enqueue(command, scope: preview.scope)
                    if delivery != .queued { state.outbox.accept(Receipt(id: command.id, scope: preview.scope, state: delivery)) }
                }
            }
            if let index = ProcessInfo.processInfo.arguments.firstIndex(of: "--ui-tab"),
               ProcessInfo.processInfo.arguments.indices.contains(index + 1),
               let requested = Int(ProcessInfo.processInfo.arguments[index + 1]) { tab = requested }
            return
        }
#endif
        hidePreview = UserDefaults.standard.object(forKey: "hide-preview") as? Bool ?? true
        _ = restore()
        if WCSession.isSupported() { WCSession.default.delegate = self; WCSession.default.activate() }
        updateWidget()
    }

    /// Preserve an unreadable cache so a temporary protected-file failure cannot erase drafts.
    @discardableResult private func restore() -> Bool {
        guard !restored, !isPreview else { return true }
        do {
            state = try LocalStore.read(WatchState.self, name: file) ?? WatchState()
            state.purgeExpired(); restored = true
            return true
        } catch {
            notice = L("缓存暂时无法读取，请解锁后重试同步。", "Cache unavailable. Unlock and sync again.")
            return false
        }
    }

    var snapshot: WatchSnapshot? { state.snapshot }
    private var isPreview: Bool {
#if DEBUG
        return ProcessInfo.processInfo.arguments.contains("--ui-demo")
#else
        return false
#endif
    }
    var conversations: [WatchConversation] { snapshot?.enabled == true ? snapshot?.conversations ?? [] : [] }
    var questions: [WatchQuestionForm] { snapshot?.enabled == true ? snapshot?.questions ?? [] : [] }
    var hostLabel: String {
        let name = snapshot?.hostName ?? ""
        return name.isEmpty ? L("iPhone 当前主机", "Current iPhone host") : name
    }
    var pending: Int { state.outbox.items.filter { !$0.state.terminal }.count }
    var connectionLabel: String {
#if DEBUG
        if isPreview && WatchPreview.screen == "offline" { return L("iPhone 暂不可达 · 演示", "iPhone unavailable · demo") }
#endif
        if snapshot?.demo == true { return L("演示数据", "Demo data") }
        if snapshot?.enabled != true { return L("等待 iPhone 设置", "Set up on iPhone") }
        if !reachable { return L("iPhone 暂不可达", "iPhone unavailable") }
        if snapshot?.hostOnline != true { return L("Host 离线", "Host offline") }
        if snapshot?.isStale() == true { return L("内容待更新", "Update needed") }
        return L("已连接", "Connected")
    }

    func setActive(_ value: Bool) {
        active = value
        if !value { receiptRefresh?.cancel(); receiptRefresh = nil; receiptRefreshID = nil }
        guard !isPreview else { return }
        if value {
            guard restore() else { return }
            var next = state; next.purgeExpired()
            persist(next); refresh(); flush()
        }
    }

    func tick() {
        guard active, !isPreview, restore() else { return }
        var next = state; next.purgeExpired()
        if next != state { persist(next) }
        if Date().timeIntervalSince(lastRefresh) >= 60 { refresh() }
        flush()
    }

    @discardableResult private func persist(_ next: WatchState) -> Bool {
        if isPreview { state = next; return true }
        guard restored else { _ = restore(); return false }
        do { try LocalStore.write(next, name: file); state = next; updateWidget(); return true }
        catch { notice = L("无法保存，请检查可用空间后重试。", "Unable to save. Check available storage and retry."); return false }
    }

    func receive(_ data: Data) {
        guard restore() else { syncing = false; return }
        do {
            let incoming = try Wire.decode(WatchSnapshot.self, from: data)
            var next = state
            if try next.apply(incoming) {
                let scopeChanged = state.snapshot?.scope != incoming.scope
                if persist(next), scopeChanged { flight = nil }
            }
            syncing = false; flush()
        } catch { syncing = false; notice = L("同步数据不可用，请在 iPhone 上重新同步。", "Sync data unavailable. Sync again from iPhone.") }
    }

    func refresh() {
        guard !isPreview, restore() else { return }
        let session = WCSession.default
        guard session.activationState == .activated else { return }
        reachable = session.isReachable
        if !session.receivedApplicationContext.isEmpty,
           let data = session.receivedApplicationContext["snapshot"] as? Data { receive(data) }
        guard reachable, !syncing else { return }
        syncing = true; lastRefresh = Date()
        session.sendMessage(["request": "snapshot"], replyHandler: { [weak self] response in
            let data = response["snapshot"] as? Data
            Task { @MainActor in
                self?.syncing = false
                if let data { self?.receive(data) }
            }
        }, errorHandler: { [weak self] _ in Task { @MainActor in self?.syncing = false } })
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 12_000_000_000)
            self?.syncing = false
        }
    }

    @discardableResult func send(text: String, to conversation: WatchConversation, scope: String?) -> Bool {
        guard let snapshot, snapshot.scope == scope, snapshot.enabled, conversation.canSend,
              conversations.contains(where: { $0.id == conversation.id && $0.canSend }) else {
            notice = L("会话或权限已变化，请返回重新选择。", "Conversation or permissions changed. Go back and choose again.")
            return false
        }
        do {
            let command = WatchCommand(scope: snapshot.scope, kind: .sendMessage, conversationId: conversation.id, text: text)
            var next = state; try next.outbox.enqueue(command, scope: snapshot.scope)
            try next.saveDraft("", conversationId: conversation.id, scope: snapshot.scope)
            guard persist(next) else { return false }
            WKInterfaceDevice.current().play(.click)
            flush(); return true
        } catch { notice = L("未能保存消息。最多 500 字，待发箱最多 40 条。", "Message not saved. Limit: 500 characters and 40 outbox items."); return false }
    }

    func flush() {
        guard !isPreview else { return }
        guard active, flight == nil, let snapshot, snapshot.enabled,
              WCSession.default.activationState == .activated, WCSession.default.isReachable,
              let item = state.outbox.next(scope: snapshot.scope) else { return }
        var next = state; next.outbox.attempted(item.id)
        guard persist(next), let data = try? Wire.encode(item.command) else { return }
        flight = item.id
        WCSession.default.sendMessage(["command": data], replyHandler: { [weak self] response in
            let data = response["receipt"] as? Data
            Task { @MainActor in self?.finish(item.id, data: data) }
        }, errorHandler: { [weak self] _ in Task { @MainActor in self?.finish(item.id, data: nil) } })
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 12_000_000_000)
            if self?.flight == item.id { self?.finish(item.id, data: nil) }
        }
    }

    private func finish(_ id: String, data: Data?) {
        // Late replies remain useful but can never mutate a different command or account.
        if let data, let receipt = try? Wire.decode(Receipt.self, from: data), receipt.id == id {
            var next = state; next.outbox.accept(receipt)
            if persist(next), receipt.state != .rejected { refreshAfterDelivery() }
        }
        if flight == id { flight = nil }
        flush()
    }

    /// Application context is the normal push path. A bounded foreground pull
    /// also catches the Host ACK/reply when connectivity wakes iPhone before JS.
    private func refreshAfterDelivery() {
        guard active, receiptRefresh == nil else { return }
        let scope = snapshot?.scope, token = UUID(); receiptRefreshID = token
        receiptRefresh = Task { @MainActor [weak self] in
            defer { if self?.receiptRefreshID == token { self?.receiptRefresh = nil; self?.receiptRefreshID = nil } }
            for delay in [1, 2, 4, 8, 15] {
                try? await Task.sleep(nanoseconds: UInt64(delay) * 1_000_000_000)
                guard !Task.isCancelled, let self, self.active, self.snapshot?.scope == scope else { return }
                self.refresh()
            }
        }
    }

    func retry(_ id: String) {
        var next = state
        do { try next.outbox.retry(id); if persist(next) { flush() } }
        catch { notice = L("消息已过期，请重新确认后发送。", "Message expired. Review and send a new message.") }
    }

    func saveDraft(_ text: String, conversation: WatchConversation, scope: String?) {
        guard !isPreview, let snapshot, snapshot.scope == scope else { return }
        var next = state
        do {
            try next.saveDraft(text, conversationId: conversation.id, scope: snapshot.scope)
            if next != state { _ = persist(next) }
        } catch { /* The composer shows size/identity errors; preserve the last valid saved draft. */ }
    }

    func togglePin(_ id: String) { var next = state; next.togglePin(id); _ = persist(next) }

    func questionSubmission(_ id: String) -> OutboxItem? {
        state.outbox.items.last { $0.command.questionId == id }
    }

    func saveAnswers(_ answers: [QuestionAnswer], step: Int, form: WatchQuestionForm, scope: String?) {
        guard let scope else { return }
        var next = state
        do { try next.saveQuestionDraft(answers, step: step, formID: form.id, scope: scope); _ = persist(next) }
        catch { /* Changed schemas and oversized drafts are never saved under a new question. */ }
    }

    @discardableResult func submitAnswers(_ answers: [QuestionAnswer], form: WatchQuestionForm, scope: String?) -> Bool {
        guard let snapshot, snapshot.enabled, snapshot.scope == scope, !snapshot.isStale(),
              questions.contains(where: { $0 == form }), questionSubmission(form.id) == nil,
              conversations.contains(where: { $0.id == form.conversationId && $0.canSend }) else {
            notice = L("问题或连接状态已变化，请同步后重新查看。", "The question or connection changed. Sync and review again."); return false
        }
        do {
            try form.validate(answers: answers)
            let command = WatchCommand(scope: snapshot.scope, kind: .answerQuestion, conversationId: form.conversationId,
                                       text: L("回答助手提问", "Answer to assistant"), questionId: form.id, answers: answers)
            var next = state; try next.outbox.enqueue(command, scope: snapshot.scope)
            guard persist(next) else { return false }
            WKInterfaceDevice.current().play(.click); flush(); return true
        } catch { notice = L("请检查必答题和所选数量。", "Check required answers and selection limits."); return false }
    }

    func remove(_ id: String) {
        var next = state
        do { try next.outbox.remove(id); _ = persist(next) }
        catch { notice = L("发送状态尚未确认，请在手机上核对。", "Delivery is uncertain. Check on iPhone.") }
    }

    func handoff(_ conversation: WatchConversation) {
        guard !isPreview else { notice = L("演示：请在 iPhone 继续。", "Demo: continue on iPhone."); return }
        guard reachable, let snapshot else { notice = L("请打开 iPhone 上的 TaroBird。", "Open TaroBird on iPhone."); return }
        let command = WatchCommand(scope: snapshot.scope, kind: .handoff, conversationId: conversation.id)
        guard let data = try? Wire.encode(command) else { return }
        WCSession.default.sendMessage(["command": data], replyHandler: { [weak self] reply in
            let data = reply["receipt"] as? Data
            Task { @MainActor in
                let receipt = data.flatMap { try? Wire.decode(Receipt.self, from: $0) }
                self?.notice = receipt?.state == .phoneAccepted
                    ? L("继续阅读请求已交给手机，请打开 TaroBird。", "Continue request sent. Open TaroBird on iPhone.")
                    : L("请打开 iPhone 上的对应会话。", "Open the conversation on iPhone.")
            }
        }, errorHandler: { [weak self] _ in Task { @MainActor in self?.notice = L("请打开 iPhone 上的 TaroBird。", "Open TaroBird on iPhone.") } })
    }

    func markRead(_ conversation: WatchConversation) {
        guard !isPreview, reachable, let snapshot, snapshot.enabled, snapshot.hostOnline, !snapshot.isStale(),
              let sequence = conversation.readSeq else {
            notice = L("请先连接手机和主机再标为已读。", "Connect iPhone and Host before marking read."); return
        }
        let command = WatchCommand(scope: snapshot.scope, kind: .markRead, conversationId: conversation.id, readSeq: sequence)
        guard let data = try? Wire.encode(command) else { return }
        WCSession.default.sendMessage(["command": data], replyHandler: { [weak self] reply in
            let data = reply["receipt"] as? Data
            Task { @MainActor in
                guard let self, self.snapshot?.scope == command.scope else { return }
                if let data, let receipt = try? Wire.decode(Receipt.self, from: data), receipt.id == command.id, receipt.scope == command.scope, receipt.state == .phoneAccepted {
                    self.refreshAfterDelivery()
                    self.notice = L("已向主机请求标为已读。", "Read request sent to Host.")
                } else { self.notice = L("尚未标为已读，请连接后重试。", "Not marked read. Reconnect and retry.") }
            }
        }, errorHandler: { [weak self] _ in
            Task { @MainActor in
                guard let self, self.snapshot?.scope == command.scope else { return }
                self.notice = L("尚未标为已读，请连接后重试。", "Not marked read. Reconnect and retry.")
            }
        })
    }

    func setPrivacy(_ value: Bool) {
        hidePreview = value
        guard !isPreview else { return }
        UserDefaults.standard.set(value, forKey: "hide-preview"); updateWidget()
    }

    func clearLocal() {
        // This explicit, confirmed user action may replace an unreadable cache.
        var next = WatchState(); next.clear()
        do {
            if !isPreview { try LocalStore.write(next, name: file) }
            state = next; restored = true; flight = nil; updateWidget()
        } catch { notice = L("无法清除缓存，请解锁后重试。", "Unable to clear cache. Unlock and try again.") }
    }

    private func updateWidget() {
        guard !isPreview else { return }
        let snapshot = state.snapshot
        let summary = WidgetSummary(unread: hidePreview ? 0 : snapshot?.unread ?? 0,
                      working: hidePreview ? 0 : conversations.filter { $0.state == .working }.count,
                      updatedAt: snapshot?.generatedAt ?? .distantPast,
                      enabled: !hidePreview && snapshot?.enabled == true)
        guard summary != WidgetSummary.load() else { return }
        summary.save()
        WidgetCenter.shared.reloadTimelines(ofKind: "TaroBirdStatus")
    }

    nonisolated func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
        Task { @MainActor [weak self] in self?.refresh() }
    }
    nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
        Task { @MainActor [weak self] in self?.reachable = session.isReachable; self?.flush() }
    }
    nonisolated func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
        guard let data = applicationContext["snapshot"] as? Data else { return }
        Task { @MainActor [weak self] in self?.receive(data) }
    }
}
