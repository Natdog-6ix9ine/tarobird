import Foundation

public enum Wire {
    public static let version = 1
    public static let maxBytes = 48 * 1024
    // Includes up to 64 phone receipts with bounded three-part question answers.
    public static let maxCacheBytes = 2 * 1024 * 1024
    public static let maxText = 500
    public static let retention: TimeInterval = 24 * 60 * 60

    public static func encode<T: Encodable>(_ value: T) throws -> Data {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .millisecondsSince1970
        let data = try encoder.encode(value)
        guard data.count <= maxBytes else { throw ContractError.oversized }
        return data
    }

    public static func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        guard data.count <= maxBytes else { throw ContractError.oversized }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .millisecondsSince1970
        return try decoder.decode(type, from: data)
    }

    public static func identifier(_ value: String) -> Bool {
        !value.isEmpty && value.utf8.count <= 160 && value.unicodeScalars.allSatisfy {
            CharacterSet.alphanumerics.contains($0) || "_-.:".unicodeScalars.contains($0)
        }
    }
}

public enum ContractError: String, Error, Equatable {
    case version, oversized, invalid, expired, scopeChanged, queueFull, unavailable
}

public enum RunState: String, Codable, Sendable {
    case idle, working, needsAttention, complete, failed
}

public struct WatchMessage: Codable, Identifiable, Equatable, Sendable {
    public var id: String
    public var role: String
    public var text: String
    public var createdAt: Date
    public var truncated: Bool?
    public var attachmentCount: Int?
    public var hasAdditionalContent: Bool?
    public var status: String?
    public init(id: String, role: String, text: String, createdAt: Date, truncated: Bool? = nil,
                attachmentCount: Int? = nil, hasAdditionalContent: Bool? = nil, status: String? = nil) {
        self.id = id; self.role = role; self.text = text; self.createdAt = createdAt
        self.truncated = truncated; self.attachmentCount = attachmentCount
        self.hasAdditionalContent = hasAdditionalContent; self.status = status
    }
}

public struct WatchConversation: Codable, Identifiable, Equatable, Sendable {
    public var id: String
    public var title: String
    public var botName: String
    public var preview: String
    public var unread: Int
    public var state: RunState
    public var updatedAt: Date
    public var canSend: Bool
    public var messages: [WatchMessage]
    public var readSeq: Int?
    public init(id: String, title: String, botName: String, preview: String, unread: Int = 0,
                state: RunState = .idle, updatedAt: Date, canSend: Bool = true, messages: [WatchMessage] = [], readSeq: Int? = nil) {
        self.id = id; self.title = title; self.botName = botName; self.preview = preview
        self.unread = unread; self.state = state; self.updatedAt = updatedAt
        self.canSend = canSend; self.messages = messages; self.readSeq = readSeq
    }
}

public enum DeliveryState: String, Codable, Sendable {
    case queued, phoneAccepted, delivered, rejected, expired
    public var terminal: Bool { [.delivered, .rejected, .expired].contains(self) }
}

public struct Receipt: Codable, Equatable, Sendable {
    public var id: String
    public var scope: String
    public var state: DeliveryState
    public init(id: String, scope: String, state: DeliveryState) {
        self.id = id; self.scope = scope; self.state = state
    }
}

/// Scope is an opaque, phone-owned account + network + opt-in epoch. Never a token.
public struct WatchSnapshot: Codable, Equatable, Sendable {
    public var version: Int = Wire.version
    public var scope: String
    public var revision: Int
    public var generatedAt: Date
    public var enabled: Bool
    public var hostOnline: Bool
    public var demo: Bool
    public var conversations: [WatchConversation]
    public var receipts: [Receipt]
    public var hostName: String?
    public var questions: [WatchQuestionForm]?
    public init(scope: String, revision: Int, generatedAt: Date, enabled: Bool = true,
                hostOnline: Bool, demo: Bool = false, conversations: [WatchConversation], receipts: [Receipt] = [],
                hostName: String? = nil, questions: [WatchQuestionForm]? = nil) {
        self.scope = scope; self.revision = revision; self.generatedAt = generatedAt
        self.enabled = enabled; self.hostOnline = hostOnline; self.demo = demo
        self.conversations = conversations; self.receipts = receipts
        self.hostName = hostName; self.questions = questions
    }

    public func validate(now: Date = Date()) throws {
        guard version == Wire.version else { throw ContractError.version }
        guard Wire.identifier(scope), revision >= 0, generatedAt.timeIntervalSince(now) <= 120,
              now.timeIntervalSince(generatedAt) < Wire.retention,
              conversations.count <= 12, receipts.count <= 64,
              Set(conversations.map(\.id)).count == conversations.count else { throw ContractError.invalid }
        for item in conversations {
            if let seq = item.readSeq, !(0...9_007_199_254_740_991).contains(seq) { throw ContractError.invalid }
            guard Wire.identifier(item.id), item.title.count <= 80, item.botName.count <= 50,
                  item.preview.count <= 200, item.unread >= 0, item.unread <= 999,
                  item.messages.count <= 6, Set(item.messages.map(\.id)).count == item.messages.count,
                  item.updatedAt.timeIntervalSince(now) <= 120 else { throw ContractError.invalid }
            for message in item.messages {
                guard Wire.identifier(message.id), ["user", "bot", "system"].contains(message.role),
                      message.text.count <= 1000, (0...999).contains(message.attachmentCount ?? 0),
                      message.status == nil || ["pending", "streaming", "complete", "error"].contains(message.status!) else { throw ContractError.invalid }
            }
        }
        guard receipts.allSatisfy({ Wire.identifier($0.id) && $0.scope == scope &&
            [.phoneAccepted, .delivered, .rejected].contains($0.state) }) else { throw ContractError.invalid }
        guard (hostName?.count ?? 0) <= 64, (questions?.count ?? 0) <= 12,
              Set((questions ?? []).map(\.id)).count == (questions?.count ?? 0) else { throw ContractError.invalid }
        for form in questions ?? [] {
            try form.validate()
            guard conversations.contains(where: { $0.id == form.conversationId }) else { throw ContractError.invalid }
        }
        _ = try Wire.encode(self)
    }

    public func isStale(now: Date = Date()) -> Bool { now.timeIntervalSince(generatedAt) > 300 }
    public var unread: Int { conversations.reduce(0) { $0 + $1.unread } }
}

public enum CommandKind: String, Codable, Sendable { case sendMessage, handoff, answerQuestion, markRead }

public struct WatchCommand: Codable, Identifiable, Equatable, Sendable {
    public var version: Int = Wire.version
    public var id: String
    public var scope: String
    public var kind: CommandKind
    public var conversationId: String
    public var text: String
    public var createdAt: Date
    public var questionId: String?
    public var answers: [QuestionAnswer]?
    public var readSeq: Int?
    public init(id: String = "watch_" + UUID().uuidString, scope: String, kind: CommandKind,
                conversationId: String, text: String = "", createdAt: Date = Date(),
                questionId: String? = nil, answers: [QuestionAnswer]? = nil, readSeq: Int? = nil) {
        self.id = id; self.scope = scope; self.kind = kind; self.conversationId = conversationId
        self.text = text.trimmingCharacters(in: .whitespacesAndNewlines); self.createdAt = createdAt
        self.questionId = questionId; self.answers = answers
        self.readSeq = readSeq
    }

    public func validate(scope expected: String, now: Date = Date()) throws {
        guard version == Wire.version else { throw ContractError.version }
        guard scope == expected else { throw ContractError.scopeChanged }
        guard Wire.identifier(id), Wire.identifier(scope), Wire.identifier(conversationId),
              createdAt.timeIntervalSince(now) <= 120 else { throw ContractError.invalid }
        guard now.timeIntervalSince(createdAt) < Wire.retention else { throw ContractError.expired }
        if kind == .markRead {
            guard let readSeq, readSeq >= 0, readSeq <= 9_007_199_254_740_991, text.isEmpty else { throw ContractError.invalid }
        } else if readSeq != nil { throw ContractError.invalid }
        if kind == .answerQuestion {
            guard let questionId, Wire.identifier(questionId), let answers, (1...3).contains(answers.count),
                  answers.allSatisfy(\.isBounded), text.count <= 500, text.utf8.count <= 4000 else { throw ContractError.invalid }
        } else if questionId != nil || answers != nil { throw ContractError.invalid }
        if kind == .sendMessage {
            guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  text.count <= Wire.maxText, text.utf8.count <= 4000 else { throw ContractError.invalid }
        } else if kind == .handoff && !text.isEmpty { throw ContractError.invalid }
    }
}
