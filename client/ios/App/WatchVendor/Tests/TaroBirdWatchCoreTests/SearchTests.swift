import XCTest
@testable import TaroBirdWatchCore

final class SearchTests: XCTestCase {
    func testDictationPunctuationAndCommonPrefixDoNotHideExactConversation() {
        let item = Demo.snapshot().conversations[2]
        XCTAssertTrue(ConversationSearch.matches(item, query: "周末出行。"))
        XCTAssertTrue(ConversationSearch.matches(item, query: "帮我找一下周末出行。"))
        XCTAssertTrue(ConversationSearch.matches(item, query: "研究助手 周末"))
        XCTAssertFalse(ConversationSearch.matches(item, query: "今天的工作"))
    }
    func testCaseWidthAndAccentNormalizationPreservesAmbiguity() {
        let item = WatchConversation(id: "a", title: "Café 12", botName: "Studio", preview: "", updatedAt: Date())
        XCTAssertTrue(ConversationSearch.matches(item, query: "Find CAFE １２."))
        XCTAssertTrue(ConversationSearch.matches(item, query: ""))
        XCTAssertFalse(ConversationSearch.matches(item, query: "？"))
        var sameName = item; sameName.id = "b"
        XCTAssertEqual([item, sameName].filter { ConversationSearch.matches($0, query: "cafe") }.count, 2)
    }
}
