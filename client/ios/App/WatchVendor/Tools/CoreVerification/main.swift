import Foundation
import TaroBirdWatchCore

// Portable integration checks for environments with Swift but without XCTest/Xcode.
let now = Date(timeIntervalSince1970: 1_800_000_000)
var checks = 0
func check(_ condition: @autoclosure () -> Bool, _ name: String) {
    guard condition() else { fatalError("FAIL: \(name)") }
    checks += 1; print("PASS: \(name)")
}
func rejects(_ name: String, _ action: () throws -> Void) {
    do { try action(); fatalError("FAIL: \(name)") } catch { checks += 1; print("PASS: \(name)") }
}
let initial = Demo.snapshot(now: now)
let encoded = try Wire.encode(initial)
let decoded = try Wire.decode(WatchSnapshot.self, from: encoded)
check(decoded == initial, "snapshot wire round trip")
try decoded.validate(now: now)
var state = WatchState(); try state.apply(decoded, now: now)
let command = WatchCommand(id: "watch_smoke", scope: initial.scope, kind: .sendMessage,
                           conversationId: "demo_daily", text: "Hello", createdAt: now)
try state.outbox.enqueue(command, scope: initial.scope, now: now)
let persisted = try JSONEncoder().encode(state)
state = try JSONDecoder().decode(WatchState.self, from: persisted)
check(state.outbox.items.count == 1, "durable outbox round trip")
try state.outbox.enqueue(command, scope: initial.scope, now: now)
check(state.outbox.items.count == 1, "duplicate id does not duplicate message")
state.outbox.attempted(command.id, now: now)
check(state.outbox.next(scope: initial.scope, now: now) == nil, "failed attempt backs off")
check(state.outbox.next(scope: initial.scope, now: now.addingTimeInterval(11))?.id == command.id, "retry retains original id")
rejects("uncertain command cannot be cancelled") { try state.outbox.remove(command.id) }
state.outbox.accept(Receipt(id: command.id, scope: "wrong", state: .delivered))
check(state.outbox.items[0].state == .queued, "cross-account receipt ignored")
state.outbox.accept(Receipt(id: command.id, scope: initial.scope, state: .phoneAccepted))
check(state.outbox.items[0].state == .phoneAccepted, "phone acceptance distinct from delivery")
state.outbox.accept(Receipt(id: command.id, scope: initial.scope, state: .delivered))
state.outbox.accept(Receipt(id: command.id, scope: initial.scope, state: .phoneAccepted))
check(state.outbox.items[0].state == .delivered, "out-of-order receipt cannot regress")
var newer = initial; newer.scope = "account-b"; newer.revision = 2
try state.apply(newer, now: now)
check(state.outbox.items.isEmpty, "account switch clears old work")
let applied = try state.apply(initial, now: now)
check(!applied && state.snapshot?.scope == "account-b", "old snapshot cannot restore previous account")
rejects("expired command rejected") { try command.validate(scope: initial.scope, now: now.addingTimeInterval(Wire.retention)) }
rejects("oversized packet rejected") { _ = try Wire.decode(WatchSnapshot.self, from: Data(repeating: 0, count: Wire.maxBytes + 1)) }
var disabled = newer; disabled.revision = 3; disabled.enabled = false
try state.apply(disabled, now: now)
check(state.snapshot?.conversations.isEmpty == true, "revocation removes content")
state.purgeExpired(now: now.addingTimeInterval(Wire.retention))
check(state.snapshot == nil, "24-hour cache retention enforced")
let form = Demo.question
try form.validate(answers: [QuestionAnswer(selected: [0])])
rejects("single choice cannot silently include a custom second answer") { try form.validate(answers: [QuestionAnswer(selected: [0], text: "Different")]) }
rejects("required question cannot be blank") { try form.validate(answers: [QuestionAnswer()]) }
var questionState = WatchState(); try questionState.apply(initial, now: now)
try questionState.saveQuestionDraft([QuestionAnswer(selected: [1])], step: 0, formID: form.id, scope: initial.scope, now: now)
questionState.togglePin("demo_daily")
let questionRoundTrip = try Wire.decode(WatchState.self, from: Wire.encode(questionState))
check(questionRoundTrip == questionState, "question answers and pinned conversations persist")
var changed = initial; changed.revision = 2; changed.questions![0].id = "changed_schema"
try questionState.apply(changed, now: now)
check(questionState.questionDrafts.isEmpty, "changed question cannot inherit old answers")
changed.revision = 3; changed.scope = "new_host"
try questionState.apply(changed, now: now)
check(questionState.pinned.isEmpty, "pinned conversations do not cross hosts")
let answerCommand = WatchCommand(scope: initial.scope, kind: .answerQuestion, conversationId: form.conversationId,
                                 createdAt: now, questionId: form.id, answers: [QuestionAnswer(selected: [0])])
var answersOutbox = Outbox(); try answersOutbox.enqueue(answerCommand, scope: initial.scope, now: now)
check(answersOutbox.items.first?.command.answers == answerCommand.answers, "structured answers survive the durable outbox")
check(ConversationSearch.matches(initial.conversations[2], query: "帮我找一下周末出行。"), "voice search tolerates dictation punctuation")
check(!ConversationSearch.matches(initial.conversations[2], query: "今天的工作"), "voice search does not invent a match")
print("\(checks) core checks passed")
