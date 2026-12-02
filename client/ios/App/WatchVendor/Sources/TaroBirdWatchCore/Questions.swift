import Foundation

public struct QuestionOption: Codable, Equatable, Sendable {
    public var label: String
    public var detail: String?
    public init(label: String, detail: String? = nil) { self.label = label; self.detail = detail }
}

public struct WatchQuestion: Codable, Equatable, Sendable {
    public var title: String
    public var prompt: String
    public var multiple: Bool
    public var required: Bool
    public var allowsText: Bool
    public var minimum: Int?
    public var maximum: Int?
    public var options: [QuestionOption]
    public init(title: String, prompt: String, multiple: Bool = false, required: Bool = true,
                allowsText: Bool = true, minimum: Int? = nil, maximum: Int? = nil, options: [QuestionOption] = []) {
        self.title = title; self.prompt = prompt; self.multiple = multiple; self.required = required
        self.allowsText = allowsText; self.minimum = minimum; self.maximum = maximum; self.options = options
    }
}

public struct QuestionAnswer: Codable, Equatable, Sendable {
    public var selected: [Int]
    public var text: String
    public init(selected: [Int] = [], text: String = "") { self.selected = selected; self.text = text }
    public var isBounded: Bool {
        selected.count <= 6 && Set(selected).count == selected.count && selected.allSatisfy { (0..<6).contains($0) }
            && text.count <= 500 && text.utf8.count <= 4000
    }
}

/// id hashes message + request + complete source schema. A changed question gets a new id.
public struct WatchQuestionForm: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    public var conversationId: String
    public var messageId: String
    public var actionId: String
    public var questions: [WatchQuestion]
    public var phoneOnlyReason: String?
    public init(id: String, conversationId: String, messageId: String, actionId: String,
                questions: [WatchQuestion], phoneOnlyReason: String? = nil) {
        self.id = id; self.conversationId = conversationId; self.messageId = messageId; self.actionId = actionId
        self.questions = questions; self.phoneOnlyReason = phoneOnlyReason
    }
    public func validate() throws {
        guard Wire.identifier(id), Wire.identifier(conversationId), Wire.identifier(messageId),
              !actionId.isEmpty, actionId.count <= 256, questions.count <= 3,
              (phoneOnlyReason?.count ?? 0) <= 200, phoneOnlyReason != nil || !questions.isEmpty else { throw ContractError.invalid }
        for q in questions {
            guard !q.prompt.isEmpty, q.prompt.count <= 500, q.title.count <= 80, q.options.count <= 6,
                  q.options.allSatisfy({ !$0.label.isEmpty && $0.label.count <= 80 && ($0.detail?.count ?? 0) <= 200 }),
                  q.minimum.map({ (0...7).contains($0) }) ?? true,
                  q.maximum.map({ (0...7).contains($0) }) ?? true else { throw ContractError.invalid }
        }
    }
    public func validate(answers: [QuestionAnswer]) throws {
        try validate()
        guard phoneOnlyReason == nil, answers.count == questions.count else { throw ContractError.unavailable }
        for (q, answer) in zip(questions, answers) {
            let hasText = !answer.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            let count = answer.selected.count + (hasText ? 1 : 0)
            guard answer.isBounded, answer.selected.allSatisfy({ q.options.indices.contains($0) }),
                  q.allowsText || !hasText, !q.required || count > 0,
                  q.multiple || count <= 1 else { throw ContractError.invalid }
            if q.multiple {
                guard count == 0 || count >= (q.minimum ?? 0), count <= (q.maximum ?? 7) else { throw ContractError.invalid }
            }
        }
    }
}

public struct QuestionDraft: Codable, Equatable, Sendable {
    public var answers: [QuestionAnswer]
    public var step: Int
    public var updatedAt: Date
}
