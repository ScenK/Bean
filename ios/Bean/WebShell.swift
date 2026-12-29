import SwiftUI
import WebKit

/// The page, served from the app's own bundle under a private scheme (a file:// page has no stable origin).
struct WebShell: UIViewRepresentable {
    let shell: Shell

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        // Each Mac's page remembers its own things (the chats it holds there).
        if let mac = shell.mac { config.websiteDataStore = WKWebsiteDataStore(forIdentifier: mac.id) }
        config.setURLSchemeHandler(BundleFiles(), forURLScheme: BundleFiles.scheme)
        config.userContentController.add(Weak(shell), name: "bean")
        config.userContentController.addUserScript(.init(source: shell.bootScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = context.coordinator
        view.scrollView.bounces = false
        view.isOpaque = false
        #if DEBUG
        view.isInspectable = true
        #endif
        shell.page = view
        view.load(URLRequest(url: URL(string: "\(BundleFiles.scheme)://app/index.html")!))
        return view
    }

    func updateUIView(_: WKWebView, context: Context) {}
    func makeCoordinator() -> Links { Links() }

    /// Links open in the browser; the page itself never navigates.
    final class Links: NSObject, WKNavigationDelegate {
        func webView(_: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let url = action.request.url else { return .cancel }
            if url.scheme == BundleFiles.scheme { return .allow }
            if action.navigationType == .linkActivated, ["http", "https"].contains(url.scheme) { await UIApplication.shared.open(url) }
            return .cancel
        }
        // iOS kills a backgrounded page's process under memory pressure, leaving it blank.
        func webViewWebContentProcessDidTerminate(_ view: WKWebView) { view.reload() }
    }

    /// The controller retains its handler; this breaks the cycle.
    private final class Weak: NSObject, WKScriptMessageHandler {
        weak var shell: Shell?
        init(_ shell: Shell) { self.shell = shell }
        func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) { shell?.userContentController(c, didReceive: m) }
    }
}

final class BundleFiles: NSObject, WKURLSchemeHandler {
    static let scheme = "bean-app"
    private static let types = ["index.html": "text/html", "app.js": "text/javascript", "app.css": "text/css"]

    func webView(_: WKWebView, start task: WKURLSchemeTask) {
        let name = task.request.url!.lastPathComponent
        guard let type = Self.types[name], let file = Bundle.main.url(forResource: name, withExtension: nil), let data = try? Data(contentsOf: file) else {
            return task.didFailWithError(URLError(.fileDoesNotExist))
        }
        task.didReceive(URLResponse(url: task.request.url!, mimeType: type, expectedContentLength: data.count, textEncodingName: "utf-8"))
        task.didReceive(data)
        task.didFinish()
    }
    func webView(_: WKWebView, stop _: WKURLSchemeTask) {}
}
