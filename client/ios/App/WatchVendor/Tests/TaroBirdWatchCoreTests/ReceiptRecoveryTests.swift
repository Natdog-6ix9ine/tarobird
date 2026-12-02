import XCTest
@testable import TaroBirdWatchCore

final class ReceiptRecoveryTests: XCTestCase {
    func testRecoveryAfterLostNativeCompletionAndTerminalMonotonicity() {
        let saved = Receipt(id: "watch_a", scope: "scope_a", state: .phoneAccepted)
        let delivered = Receipt(id: saved.id, scope: saved.scope, state: .delivered)
        let restored = mergeRecoveredReceipts(existing: [saved], recovered: [delivered], scope: saved.scope)
        XCTAssertEqual(restored, [delivered])
        XCTAssertEqual(mergeRecoveredReceipts(existing: restored, recovered: [saved, Receipt(id: saved.id, scope: saved.scope, state: .rejected)], scope: saved.scope), restored)
        XCTAssertEqual(mergeRecoveredReceipts(existing: [], recovered: [delivered], scope: saved.scope), [delivered])
    }
    func testScopeAndCapacityNeverImportAnotherAccountsReceipts() {
        let receipts = (0..<70).map { Receipt(id: "watch_\($0)", scope: "scope_a", state: .delivered) }
        let result = mergeRecoveredReceipts(existing: [], recovered: receipts + [Receipt(id: "foreign", scope: "scope_b", state: .delivered)], scope: "scope_a")
        XCTAssertEqual(result.count, 64)
        XCTAssertEqual(result.first?.id, "watch_6")
        XCTAssertFalse(result.contains { $0.id == "foreign" })
    }
}
