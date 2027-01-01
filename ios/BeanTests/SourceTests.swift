import XCTest

/// The app is native, and what it shows comes over its one connection: no web page, nothing fetched behind the Mac's back.
/// Nor does the system keep any of it: a chat off the record could be open.
final class SourceTests: XCTestCase {
    func testTheAppUsesNoneOfTheBannedAPIs() throws {
        let app = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appending(path: "Bean")
        let files = try XCTUnwrap(FileManager.default.enumerator(at: app, includingPropertiesForKeys: nil)).compactMap { $0 as? URL }.filter { $0.pathExtension == "swift" }
        XCTAssertTrue(files.contains { $0.lastPathComponent == "BeanApp.swift" }, "no sources in \(app.path())")
        for file in files {
            let source = try String(contentsOf: file, encoding: .utf8)
            for banned in ["WKWebView", "WebShell", "AsyncImage", "URLSession", "LPMetadataProvider", "SceneStorage", "NSUserActivity"] where source.contains(banned) {
                XCTFail("\(file.lastPathComponent) uses \(banned)")
            }
        }
    }
}
