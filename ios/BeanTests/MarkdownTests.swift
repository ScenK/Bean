import XCTest
@testable import Bean

final class MarkdownTests: XCTestCase {
    private func words(_ text: AttributedString) -> String { String(text.characters) }
    private func links(_ source: String) -> [String] { Markdown(source).blocks.flatMap { $0.text.runs.compactMap { $0.link?.absoluteString } } }

    func testBlocks() {
        let blocks = Markdown("# Title\n\nOne **bold**\nline\n\n- a\n- b\n  1. c\n\n> said\n\n```sh\nls -la\n\necho\n```\n\n---\n\nend").blocks
        XCTAssertEqual(blocks.map(\.kind), [.heading(1), .paragraph, .paragraph, .paragraph, .paragraph, .paragraph, .code, .rule, .paragraph])
        XCTAssertEqual(blocks.map { words($0.text) }, ["Title", "One bold\nline", "a", "b", "c", "said", "ls -la\n\necho", "", "end"])
        XCTAssertEqual(blocks.map(\.marker), [nil, nil, "•", "•", "1.", nil, nil, nil, nil])
        XCTAssertEqual(blocks.map(\.depth), [0, 0, 1, 1, 2, 0, 0, 0, 0])
        XCTAssertEqual(blocks.map(\.isQuote), [false, false, false, false, false, true, false, false, false])
    }

    func testATable() {
        let blocks = Markdown("| a | b |\n|---|---|\n| **1** x | 2 |\n| 3 | 4 |").blocks
        XCTAssertEqual(blocks.count, 1)
        guard case .table(let rows)? = blocks.first?.kind else { return XCTFail("\(blocks)") }
        XCTAssertEqual(rows.map { $0.map(words) }, [["a", "b"], ["1 x", "2"], ["3", "4"]])
    }

    func testAPreviewIsItsFirstWordsWithoutMarks() {
        XCTAssertEqual(Markdown("**Yesterday:** a quiet day").preview, "Yesterday: a quiet day")
        XCTAssertEqual(Markdown("# Title\n\n- a [link](https://example.com)\n- some `code`").preview, "Title\na link\nsome code")
        XCTAssertEqual(Markdown("| a | b |\n|---|---|\n| **1** |  |\n\nend").preview, "a · b\n1\nend")
        XCTAssertEqual(Markdown("---\n\nend").preview, "end")
        XCTAssertEqual(Markdown("ab **" + String(repeating: "x", count: 300) + "**").preview, "ab " + String(repeating: "x", count: 197), "cut inside the bold words")
    }

    /// Shown, an image from the web would tell its owner that it was.
    func testAnImageIsItsWordsAndALink() {
        let blocks = Markdown("See ![a cat](https://example.com/cat.png) and ![](https://example.com/x.png) and ![mine](file:///tmp/a.png)").blocks
        XCTAssertEqual(words(blocks[0].text), "See a cat and https://example.com/x.png and mine")
        XCTAssertEqual(links("![a cat](https://example.com/cat.png) ![mine](file:///tmp/a.png)"), ["https://example.com/cat.png"])
        XCTAssertFalse(blocks[0].text.runs.contains { $0.imageURL != nil })
    }

    func testAddressesBecomeLinks() {
        XCTAssertEqual(links("Go to https://example.com/1（说明）, or (http://a.b/c)."), ["https://example.com/1", "http://a.b/c"])
        XCTAssertEqual(links("`https://example.com`\n\n```\nhttps://example.com\n```"), [])
    }

    func testOnlyTheWebLeavesTheApp() {
        func tap(_ url: String) -> Markdown.Tap { Markdown.tap(URL(string: url)!) }
        XCTAssertEqual(tap("https://example.com"), .web(URL(string: "https://example.com")!))
        XCTAssertEqual(tap("file:///Users/ann/my%20notes.md#L10"), .onMac(path: "/Users/ann/my notes.md"))
        XCTAssertEqual(tap("src/main.ts"), .onMac(path: "src/main.ts"))
        for other in ["file://server/share", "javascript:alert(1)", "tel:911", "bean://x"] { XCTAssertEqual(tap(other), .nothing, other) }
    }
}
