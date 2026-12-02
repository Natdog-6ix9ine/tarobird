import XCTest
@testable import TaroBirdWatchCore

final class ContractTests: XCTestCase {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    func command(id: String = "watch_test", scope: String = "demo-watch-v1", text: String = "Hello") -> WatchCommand {
        WatchCommand(id: id, scope: scope, kind: .sendMessage, conversationId: "demo_daily", text: text, createdAt: now)
    }
    func testWireDatesMatchJavaScriptMilliseconds() throws {
        let data = try Wire.encode(command())
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(json["createdAt"] as? Double, now.timeIntervalSince1970 * 1000)
        XCTAssertEqual(try Wire.decode(WatchCommand.self, from: data), command())
    }
    func testReadWatermarkIsBoundedAndNeverEntersTheMessageOutbox() throws {
        var c = WatchCommand(scope: "demo-watch-v1", kind: .markRead, conversationId: "demo_daily", createdAt: now, readSeq: 42)
        XCTAssertNoThrow(try c.validate(scope: "demo-watch-v1", now: now))
        var outbox = Outbox()
        XCTAssertThrowsError(try outbox.enqueue(c, scope: "demo-watch-v1", now: now))
        for invalid in [-1, 9_007_199_254_740_992] {
            c.readSeq = invalid
            XCTAssertThrowsError(try c.validate(scope: "demo-watch-v1", now: now))
        }
        c.readSeq = nil
        XCTAssertThrowsError(try c.validate(scope: "demo-watch-v1", now: now))
        c.readSeq = 42; c.text = "Unexpected message"
        XCTAssertThrowsError(try c.validate(scope: "demo-watch-v1", now: now))
        c.kind = .sendMessage
        XCTAssertThrowsError(try c.validate(scope: "demo-watch-v1", now: now))
        var snapshot = Demo.snapshot(now: now)
        snapshot.conversations[0].readSeq = -1
        XCTAssertThrowsError(try snapshot.validate(now: now))
        snapshot.conversations[0].readSeq = 42
        XCTAssertEqual(try Wire.decode(WatchSnapshot.self, from: Wire.encode(snapshot)).conversations[0].readSeq, 42)
    }
    func testLimitsAndUnsupportedVersionsReject() throws {
        XCTAssertThrowsError(try command(text: "  ").validate(scope: "demo-watch-v1", now: now))
        XCTAssertThrowsError(try command(text: String(repeating: "字", count: 501)).validate(scope: "demo-watch-v1", now: now))
        XCTAssertThrowsError(try Wire.decode(WatchSnapshot.self, from: Data(repeating: 0, count: Wire.maxBytes + 1)))
        var snapshot = Demo.snapshot(now: now); snapshot.version = 2
        XCTAssertThrowsError(try snapshot.validate(now: now))
        snapshot.version = 1; snapshot.conversations.append(snapshot.conversations[0])
        XCTAssertThrowsError(try snapshot.validate(now: now))
    }
    func testExpiredFutureAndCrossAccountCommandsReject() {
        XCTAssertThrowsError(try command().validate(scope: "different-account", now: now))
        XCTAssertThrowsError(try command().validate(scope: "demo-watch-v1", now: now.addingTimeInterval(Wire.retention)))
        XCTAssertThrowsError(try command().validate(scope: "demo-watch-v1", now: now.addingTimeInterval(-121)))
    }
    func testRetryUsesSameIDAndHasBoundedBackoff() throws {
        var outbox = Outbox(); try outbox.enqueue(command(), scope: "demo-watch-v1", now: now)
        for attempt in 0..<3 {
            let date = now.addingTimeInterval(Double(attempt) * 100)
            XCTAssertEqual(outbox.next(scope: "demo-watch-v1", now: date)?.id, "watch_test")
            outbox.attempted("watch_test", now: date)
            XCTAssertNil(outbox.next(scope: "demo-watch-v1", now: date))
        }
        XCTAssertNil(outbox.next(scope: "demo-watch-v1", now: now.addingTimeInterval(1000)))
        try outbox.retry("watch_test", now: now.addingTimeInterval(1000))
        XCTAssertEqual(outbox.next(scope: "demo-watch-v1", now: now.addingTimeInterval(1000))?.command.id, "watch_test")
    }
    func testDuplicatePayloadAndCapacity() throws {
        var outbox = Outbox()
        try outbox.enqueue(command(), scope: "demo-watch-v1", now: now)
        try outbox.enqueue(command(), scope: "demo-watch-v1", now: now)
        XCTAssertEqual(outbox.items.count, 1)
        XCTAssertThrowsError(try outbox.enqueue(command(text: "Changed payload"), scope: "demo-watch-v1", now: now))
        for n in 1..<40 { try outbox.enqueue(command(id: "watch_\(n)"), scope: "demo-watch-v1", now: now) }
        XCTAssertThrowsError(try outbox.enqueue(command(id: "overflow"), scope: "demo-watch-v1", now: now))
    }
    func testAcceptanceIsNotDeliveryAndTerminalReceiptCannotRegress() throws {
        var outbox = Outbox(); try outbox.enqueue(command(), scope: "demo-watch-v1", now: now)
        outbox.accept(Receipt(id: "watch_test", scope: "other", state: .delivered))
        XCTAssertEqual(outbox.items[0].state, .queued)
        outbox.accept(Receipt(id: "watch_test", scope: "demo-watch-v1", state: .phoneAccepted))
        XCTAssertEqual(outbox.items[0].state, .phoneAccepted)
        XCTAssertNil(outbox.next(scope: "demo-watch-v1", now: now))
        outbox.accept(Receipt(id: "watch_test", scope: "demo-watch-v1", state: .delivered))
        outbox.accept(Receipt(id: "watch_test", scope: "demo-watch-v1", state: .phoneAccepted))
        outbox.accept(Receipt(id: "watch_test", scope: "demo-watch-v1", state: .rejected))
        XCTAssertEqual(outbox.items[0].state, .delivered)
    }
    func testAccountChangeClearsOutboxAndRejectsReorderedSnapshot() throws {
        var state = WatchState(); try state.apply(Demo.snapshot(now: now), now: now)
        try state.outbox.enqueue(command(), scope: "demo-watch-v1", now: now)
        var newer = Demo.snapshot(now: now, revision: 2); newer.scope = "second-account"
        XCTAssertTrue(try state.apply(newer, now: now)); XCTAssertTrue(state.outbox.items.isEmpty)
        XCTAssertFalse(try state.apply(Demo.snapshot(now: now), now: now))
        XCTAssertEqual(state.snapshot?.scope, "second-account")
    }
    func testRevocationAndRetentionPurgeContent() throws {
        var state = WatchState(); try state.apply(Demo.snapshot(now: now), now: now)
        var disabled = Demo.snapshot(now: now, revision: 2); disabled.enabled = false
        try state.apply(disabled, now: now)
        XCTAssertTrue(state.snapshot!.conversations.isEmpty)
        state.purgeExpired(now: now.addingTimeInterval(Wire.retention))
        XCTAssertNil(state.snapshot)
    }
    func testUncertainSendCannotBeCancelled() throws {
        var outbox = Outbox(); try outbox.enqueue(command(), scope: "demo-watch-v1", now: now)
        outbox.attempted("watch_test", now: now)
        XCTAssertThrowsError(try outbox.remove("watch_test"))
        outbox.expire(now: now.addingTimeInterval(Wire.retention))
        XCTAssertEqual(outbox.items[0].state, .expired)
        try outbox.remove("watch_test"); XCTAssertTrue(outbox.items.isEmpty)
    }
    func testUnknownJSONFieldsAreForwardCompatible() throws {
        var json = try XCTUnwrap(JSONSerialization.jsonObject(with: Wire.encode(command())) as? [String: Any])
        json["futureFeature"] = "ignored"
        let result = try Wire.decode(WatchCommand.self, from: JSONSerialization.data(withJSONObject: json))
        XCTAssertEqual(result, command())
    }
    func testDraftRestoresAndNeverCrossesAccountBoundary() throws {
        var state = WatchState(); try state.apply(Demo.snapshot(now: now), now: now)
        try state.saveDraft("A draft 👩🏽‍💻", conversationId: "demo_daily", scope: "demo-watch-v1", now: now)
        state = try JSONDecoder().decode(WatchState.self, from: JSONEncoder().encode(state))
        XCTAssertEqual(state.drafts["demo_daily"]?.text, "A draft 👩🏽‍💻")
        var next = Demo.snapshot(now: now, revision: 2); next.scope = "other-account"
        try state.apply(next, now: now)
        XCTAssertTrue(state.drafts.isEmpty)
        XCTAssertThrowsError(try state.saveDraft("wrong", conversationId: "demo_daily", scope: "demo-watch-v1", now: now))
    }
    func testOldCacheWithoutDraftsDecodesAndDraftExpires() throws {
        let data = try JSONSerialization.data(withJSONObject: ["outbox": ["items": []]])
        var state = try JSONDecoder().decode(WatchState.self, from: data)
        XCTAssertTrue(state.drafts.isEmpty)
        try state.apply(Demo.snapshot(now: now), now: now)
        try state.saveDraft("Temporary", conversationId: "demo_daily", scope: "demo-watch-v1", now: now)
        state.purgeExpired(now: now.addingTimeInterval(Wire.retention))
        XCTAssertTrue(state.drafts.isEmpty)
    }
}
