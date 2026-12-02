import Foundation

public struct OutboxItem: Codable, Identifiable, Equatable, Sendable {
    public var id: String { command.id }
    public var command: WatchCommand
    public var state: DeliveryState = .queued
    public var attempts: Int = 0
    public var nextAttemptAt: Date
    public init(command: WatchCommand) { self.command = command; nextAttemptAt = command.createdAt }
}

/// Value type: callers persist the new value atomically before sending or showing success.
public struct Outbox: Codable, Equatable, Sendable {
    public private(set) var items: [OutboxItem] = []
    public init() {}

    public mutating func enqueue(_ command: WatchCommand, scope: String, now: Date = Date()) throws {
        try command.validate(scope: scope, now: now)
        guard command.kind == .sendMessage || command.kind == .answerQuestion else { throw ContractError.invalid }
        if let existing = items.first(where: { $0.id == command.id }) {
            guard existing.command == command else { throw ContractError.invalid }
            return
        }
        expire(now: now)
        items.removeAll { $0.state.terminal && now.timeIntervalSince($0.command.createdAt) >= Wire.retention }
        guard items.count < 40 else { throw ContractError.queueFull }
        items.append(OutboxItem(command: command))
    }

    public func next(scope: String, now: Date = Date()) -> OutboxItem? {
        items.first { $0.command.scope == scope && $0.state == .queued && $0.attempts < 3 &&
            $0.nextAttemptAt <= now && now.timeIntervalSince($0.command.createdAt) < Wire.retention }
    }

    public mutating func attempted(_ id: String, now: Date = Date()) {
        guard let i = items.firstIndex(where: { $0.id == id }), items[i].state == .queued else { return }
        items[i].attempts += 1
        items[i].nextAttemptAt = now.addingTimeInterval(pow(2, Double(items[i].attempts)) * 5)
    }

    public mutating func accept(_ receipt: Receipt) {
        guard let i = items.firstIndex(where: { $0.id == receipt.id && $0.command.scope == receipt.scope }),
              !items[i].state.terminal,
              [.phoneAccepted, .delivered, .rejected].contains(receipt.state) else { return }
        items[i].state = receipt.state
    }

    public mutating func retry(_ id: String, now: Date = Date()) throws {
        guard let i = items.firstIndex(where: { $0.id == id }), items[i].state == .queued,
              now.timeIntervalSince(items[i].command.createdAt) < Wire.retention else { throw ContractError.expired }
        items[i].attempts = 0; items[i].nextAttemptAt = now
    }

    public mutating func expire(now: Date = Date()) {
        for i in items.indices where items[i].state == .queued &&
            now.timeIntervalSince(items[i].command.createdAt) >= Wire.retention { items[i].state = .expired }
    }

    public mutating func clear() { items.removeAll() }

    /// Uncertain in-flight messages cannot be cancelled locally: the phone may have received them.
    public mutating func remove(_ id: String) throws {
        guard let item = items.first(where: { $0.id == id }),
              item.state.terminal || (item.state == .queued && item.attempts == 0) else { throw ContractError.unavailable }
        items.removeAll { $0.id == id }
    }
}

public struct WatchDraft: Codable, Equatable, Sendable {
    public var text: String
    public var updatedAt: Date
}

public struct WatchState: Codable, Equatable, Sendable {
    public private(set) var snapshot: WatchSnapshot?
    public var outbox = Outbox()
    public private(set) var drafts: [String: WatchDraft] = [:]
    public private(set) var questionDrafts: [String: QuestionDraft] = [:]
    public private(set) var pinned: Set<String> = []
    public init() {}

    private enum CodingKeys: String, CodingKey { case snapshot, outbox, drafts, questionDrafts, pinned }
    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        snapshot = try values.decodeIfPresent(WatchSnapshot.self, forKey: .snapshot)
        outbox = try values.decodeIfPresent(Outbox.self, forKey: .outbox) ?? Outbox()
        drafts = try values.decodeIfPresent([String: WatchDraft].self, forKey: .drafts) ?? [:]
        questionDrafts = try values.decodeIfPresent([String: QuestionDraft].self, forKey: .questionDrafts) ?? [:]
        pinned = try values.decodeIfPresent(Set<String>.self, forKey: .pinned) ?? []
    }

    public mutating func togglePin(_ id: String) {
        guard snapshot?.enabled == true, snapshot?.conversations.contains(where: { $0.id == id }) == true else { return }
        if pinned.contains(id) { pinned.remove(id) } else { pinned.insert(id) }
    }

    public mutating func saveQuestionDraft(_ answers: [QuestionAnswer], step: Int, formID: String, scope: String, now: Date = Date()) throws {
        guard snapshot?.enabled == true, snapshot?.scope == scope,
              let form = snapshot?.questions?.first(where: { $0.id == formID }),
              answers.count == form.questions.count, answers.allSatisfy(\.isBounded), form.questions.indices.contains(step) else { throw ContractError.invalid }
        questionDrafts[formID] = QuestionDraft(answers: answers, step: step, updatedAt: now)
    }

    public mutating func saveDraft(_ text: String, conversationId: String, scope: String, now: Date = Date()) throws {
        guard snapshot?.enabled == true, snapshot?.scope == scope,
              snapshot?.conversations.contains(where: { $0.id == conversationId && $0.canSend }) == true else { throw ContractError.scopeChanged }
        guard text.count <= Wire.maxText, text.utf8.count <= 4000 else { throw ContractError.oversized }
        if text.isEmpty { drafts.removeValue(forKey: conversationId) }
        else { drafts[conversationId] = WatchDraft(text: text, updatedAt: now) }
    }

    @discardableResult
    public mutating func apply(_ incoming: WatchSnapshot, now: Date = Date()) throws -> Bool {
        try incoming.validate(now: now)
        if let previous = snapshot {
            // Scope rotation must also advance the globally monotonic phone revision.
            guard incoming.revision > previous.revision else { return false }
            if incoming.scope != previous.scope { outbox.clear(); drafts.removeAll(); questionDrafts.removeAll(); pinned.removeAll() }
        }
        snapshot = incoming
        if !incoming.enabled { clear(); snapshot = incoming; snapshot?.conversations = []; snapshot?.questions = [] }
        let permitted = Set(incoming.conversations.filter(\.canSend).map(\.id))
        drafts = drafts.filter { permitted.contains($0.key) && now.timeIntervalSince($0.value.updatedAt) < Wire.retention }
        pinned = pinned.intersection(Set(incoming.conversations.map(\.id)))
        let forms = Set((incoming.questions ?? []).filter { permitted.contains($0.conversationId) }.map(\.id))
        questionDrafts = questionDrafts.filter { forms.contains($0.key) && now.timeIntervalSince($0.value.updatedAt) < Wire.retention }
        for receipt in incoming.receipts { outbox.accept(receipt) }
        outbox.expire(now: now)
        drafts = drafts.filter { now.timeIntervalSince($0.value.updatedAt) < Wire.retention }
        return true
    }

    public mutating func purgeExpired(now: Date = Date()) {
        outbox.expire(now: now)
        drafts = drafts.filter { now.timeIntervalSince($0.value.updatedAt) < Wire.retention }
        questionDrafts = questionDrafts.filter { now.timeIntervalSince($0.value.updatedAt) < Wire.retention }
        if let snapshot, now.timeIntervalSince(snapshot.generatedAt) >= Wire.retention {
            clear()
        }
    }

    public mutating func clear() { snapshot = nil; outbox.clear(); drafts.removeAll(); questionDrafts.removeAll(); pinned.removeAll() }
}
