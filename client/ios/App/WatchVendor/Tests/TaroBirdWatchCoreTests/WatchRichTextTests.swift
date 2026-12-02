import XCTest
@testable import TaroBirdWatchCore

final class WatchRichTextTests: XCTestCase {
    func testTablesRetainLabelsEmptyCellsAndExtraColumns() {
        XCTAssertEqual(WatchRichText.parse("| Name | Value |\n| :--- | ---: |\n| A | |\n| B | 2 | extra |"), [
            .table(headers: ["Name", "Value"], rows: [["A", ""], ["B", "2", "extra"]])
        ])
    }
    func testEscapedAndCodePipesAreNotColumns() {
        XCTAssertEqual(WatchRichText.parse("a | b\n--- | ---\nx\\|y | ``a|b``\n`unclosed | still a column"), [
            .table(headers: ["a", "b"], rows: [["x\\|y", "``a|b``"], ["`unclosed", "still a column"]])
        ])
    }
    func testMalformedTableIsPreservedAsParagraph() {
        let input = "a | b\n-- | ---\n1 | 2"
        XCTAssertEqual(WatchRichText.parse(input), [.paragraph(input)])
    }
    func testBlockHierarchyAndTaskLists() {
        XCTAssertEqual(WatchRichText.parse("## Plan\nHello **world**\n\n- First\n  - [x] Done\n2. Next\n> Keep this\n> and this\n\n---"), [
            .heading(2, "Plan"), .paragraph("Hello **world**"), .list(marker: "•", depth: 0, text: "First"),
            .list(marker: "☑", depth: 1, text: "Done"), .list(marker: "2.", depth: 0, text: "Next"),
            .quote("Keep this\nand this"), .divider
        ])
    }
    func testFencesRetainWhitespaceAndUnfinishedStreamingCode() {
        XCTAssertEqual(WatchRichText.parse("```swift\n  let x = 1\n# not a heading\n```\nTail"), [
            .code(language: "swift", text: "  let x = 1\n# not a heading"), .paragraph("Tail")])
        XCTAssertEqual(WatchRichText.parse("~~~\n  pending"), [.code(language: "", text: "  pending")])
    }
    func testWireMetadataBackwardCompatibilityAndBounds() throws {
        let old = Data(#"{"id":"m","role":"bot","text":"Hi","createdAt":0}"#.utf8)
        let message = try Wire.decode(WatchMessage.self, from: old)
        XCTAssertNil(message.truncated)
        var snapshot = Demo.snapshot()
        snapshot.conversations[0].messages[0].attachmentCount = -1
        XCTAssertThrowsError(try snapshot.validate())
        snapshot.conversations[0].messages[0].attachmentCount = 2
        snapshot.conversations[0].messages[0].status = "invented"
        XCTAssertThrowsError(try snapshot.validate())
    }
}
