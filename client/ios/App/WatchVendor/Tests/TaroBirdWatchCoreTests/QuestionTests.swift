import XCTest
@testable import TaroBirdWatchCore

final class QuestionTests: XCTestCase {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    func testSingleChoiceAndFreeTextAreExclusiveAndRequired() throws {
        let form = Demo.question
        try form.validate(answers: [QuestionAnswer(selected: [0])])
        try form.validate(answers: [QuestionAnswer(text: "另一个地方")])
        XCTAssertThrowsError(try form.validate(answers: [QuestionAnswer()]))
        XCTAssertThrowsError(try form.validate(answers: [QuestionAnswer(selected: [0], text: "Both")]))
        XCTAssertThrowsError(try form.validate(answers: [QuestionAnswer(selected: [6])]))
        XCTAssertThrowsError(try form.validate(answers: [QuestionAnswer(selected: [0, 0])]))
    }
    func testMultipleSelectionCountsCustomAnswerAndHonorsLimits() throws {
        var form = Demo.question
        form.questions[0].multiple = true; form.questions[0].minimum = 2; form.questions[0].maximum = 2
        try form.validate(answers: [QuestionAnswer(selected: [0], text: "Custom")])
        XCTAssertThrowsError(try form.validate(answers: [QuestionAnswer(selected: [0])]))
        XCTAssertThrowsError(try form.validate(answers: [QuestionAnswer(selected: [0, 1], text: "Extra")]))
    }
    func testQuestionDraftRoundTripAndSchemaRemoval() throws {
        var state = WatchState(); try state.apply(Demo.snapshot(now: now), now: now)
        try state.saveQuestionDraft([QuestionAnswer(selected: [0])], step: 0, formID: Demo.question.id, scope: "demo-watch-v1", now: now)
        state.togglePin("demo_daily")
        let restored = try Wire.decode(WatchState.self, from: Wire.encode(state))
        XCTAssertEqual(restored, state)
        var updated = Demo.snapshot(now: now, revision: 2); updated.questions![0].id = "new_schema"
        try state.apply(updated, now: now)
        XCTAssertTrue(state.questionDrafts.isEmpty)
        XCTAssertEqual(state.pinned, ["demo_daily"])
        updated.revision = 3; updated.scope = "another_host"
        try state.apply(updated, now: now)
        XCTAssertTrue(state.pinned.isEmpty)
    }
    func testAnswerOutboxPreservesStructuredDataAcrossRetry() throws {
        let command = WatchCommand(id: "watch_answer", scope: "demo-watch-v1", kind: .answerQuestion, conversationId: "demo_research",
                                   text: "Answer", createdAt: now, questionId: Demo.question.id, answers: [QuestionAnswer(selected: [1])])
        var outbox = Outbox(); try outbox.enqueue(command, scope: command.scope, now: now)
        outbox.attempted(command.id, now: now)
        try outbox.retry(command.id, now: now)
        XCTAssertEqual(outbox.items.first?.command, command)
        XCTAssertEqual(try Wire.decode(Outbox.self, from: Wire.encode(outbox)), outbox)
        XCTAssertThrowsError(try command.validate(scope: "another_host", now: now))
    }
    func testPhoneOnlyAndOversizeAnswersCannotSubmit() throws {
        var form = Demo.question; form.phoneOnlyReason = "requires_phone"
        XCTAssertThrowsError(try form.validate(answers: [QuestionAnswer(selected: [0])]))
        form.phoneOnlyReason = nil
        XCTAssertThrowsError(try form.validate(answers: [QuestionAnswer(text: String(repeating: "字", count: 501))]))
    }
    func testOldStateDecodesWithoutNewOptionalFields() throws {
        let data = Data("{\"outbox\":{\"items\":[]},\"drafts\":{}}".utf8)
        let state = try Wire.decode(WatchState.self, from: data)
        XCTAssertTrue(state.questionDrafts.isEmpty); XCTAssertTrue(state.pinned.isEmpty)
    }
    func testMaximumReceiptHistoryFitsBoundedDiskCache() throws {
        let text = String(repeating: "👩🏽‍💻", count: 250)
        let commands = (0..<64).map { index in
            WatchCommand(id: "watch_answer_\(index)", scope: "demo-watch-v1", kind: .answerQuestion,
                         conversationId: "demo_research", text: text, createdAt: now, questionId: "question_\(index)",
                         answers: (0..<3).map { _ in QuestionAnswer(text: text) })
        }
        for command in commands { try command.validate(scope: "demo-watch-v1", now: now) }
        let data = try JSONEncoder().encode(commands)
        XCTAssertGreaterThan(data.count, 512 * 1024)
        XCTAssertLessThan(data.count + Wire.maxBytes + 64 * 1024, Wire.maxCacheBytes)
    }
}
