import AppKit
import Security
import WebKit

private let address = "127.0.0.1"
private let routes: Set<String> = ["/", "/index.html", "/projects", "/invitations", "/settings", "/account"]

private struct Launch {
    let url: URL
    let port: Int
    let leaf: SecCertificate
    let probe: Bool
    let profile: UUID?

    init?(_ args: [String]) {
        guard (3...4).contains(args.count), let url = URL(string: args[0]),
              let port = url.port, (1024...65535).contains(port),
              args[0] == "https://\(address):\(port)/account",
              let attrs = try? FileManager.default.attributesOfItem(atPath: args[1]),
              attrs[.type] as? FileAttributeType == .typeRegular,
              let size = attrs[.size] as? NSNumber, (1...65536).contains(size.intValue),
              let raw = try? Data(contentsOf: URL(fileURLWithPath: args[1])), raw.count == size.intValue
        else { return nil }
        let der: Data
        if let pem = String(data: raw, encoding: .ascii) {
            let lines = pem.split(whereSeparator: { $0.isWhitespace && $0 != " " })
            guard lines.first == "-----BEGIN CERTIFICATE-----", lines.last == "-----END CERTIFICATE-----",
                  let bytes = Data(base64Encoded: lines.dropFirst().dropLast().joined()) else { return nil }
            der = bytes
        } else {
            der = raw
        }
        guard let cert = SecCertificateCreateWithData(nil, der as CFData),
              SecCertificateCopyData(cert) as Data == der else { return nil }
        self.url = url
        self.port = port
        self.leaf = cert
        self.probe = args.count == 3 && args[2] == "--probe"
        if args.count == 4 {
            guard args[2] == "--profile", let id = UUID(uuidString: args[3]) else { return nil }
            profile = id
        } else {
            guard probe else { return nil }
            profile = nil
        }
    }

    func local(_ url: URL?) -> Bool {
        guard let url else { return false }
        return url.scheme == "https" && url.host == address && url.port == port
            && url.user == nil && url.password == nil && routes.contains(url.path)
    }

    // The supplied certificate is an anchor for this connection only. Explicit
    // leaf comparison also rejects other certificates signed by that anchor.
    func accepts(_ trust: SecTrust) -> Bool {
        guard SecTrustSetNetworkFetchAllowed(trust, false) == errSecSuccess,
              SecTrustSetPolicies(trust, SecPolicyCreateSSL(true, address as CFString)) == errSecSuccess,
              SecTrustSetAnchorCertificates(trust, [leaf] as CFArray) == errSecSuccess,
              SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess,
              SecTrustEvaluateWithError(trust, nil),
              let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
              let server = chain.first else { return false }
        return SecCertificateCopyData(server) as Data == SecCertificateCopyData(leaf) as Data
    }
}

@MainActor
private final class Window: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate {
    private let launch: Launch
    private var web: WKWebView?
    private var window: NSWindow?
    private var hasDocument = false
    private var confirmedClose = false
    private var pinned = false
    private var finished = false
    private var ruleDirectory: URL?
    private var rules: WKContentRuleListStore?

    init(_ launch: Launch) { self.launch = launch }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                                    attributes: [.posixPermissions: 0o700])
            ruleDirectory = directory
        } catch { fail("Cannot create the private content filter."); return }
        // App-bound domains cover the top-level site. Also restrict subresources,
        // including requests to other services on the same loopback address.
        let list = #"""
        [
          {"trigger":{"url-filter":"^[a-z]+:"},"action":{"type":"block"}},
          {"trigger":{"url-filter":"^(blob:)?https://127\\.0\\.0\\.1:\#(launch.port)/"},"action":{"type":"ignore-previous-rules"}}
        ]
        """#
        rules = WKContentRuleListStore(url: directory)
        rules?.compileContentRuleList(forIdentifier: "Story", encodedContentRuleList: list) { [weak self] rule, _ in
            guard let self else { return }
            guard let rule else { self.fail("Cannot apply the local network restrictions."); return }
            self.start(rule)
        }
        if launch.probe {
            DispatchQueue.main.asyncAfter(deadline: .now() + 26) { [weak self] in self?.fail("Window probe timed out.") }
        }
    }

    // AppKit can close or replace a document without the browser's
    // beforeunload prompt. Offline editing can run at /projects and pending
    // saves survive React route changes, so a URL test cannot detect safety.
    private func mayLeaveEditor(_ action: String) -> Bool {
        guard hasDocument else { return true }
        guard !launch.probe else { return false }
        let alert = NSAlert()
        alert.messageText = action + " Story Theater?"
        alert.informativeText = "Changes still being saved may be lost. Check your timeline and draft before leaving."
        alert.addButton(withTitle: "Stay")
        alert.addButton(withTitle: action)
        return alert.runModal() == .alertSecondButtonReturn
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        confirmedClose = mayLeaveEditor("Close")
        return confirmedClose
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        confirmedClose || mayLeaveEditor("Close") ? .terminateNow : .terminateCancel
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationWillTerminate(_ notification: Notification) { cleanRules() }

    private func cleanRules() {
        rules = nil
        if let ruleDirectory { try? FileManager.default.removeItem(at: ruleDirectory) }
        ruleDirectory = nil
    }

    private func start(_ rule: WKContentRuleList) {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = launch.profile.map { WKWebsiteDataStore(forIdentifier: $0) } ?? .nonPersistent()
        config.limitsNavigationsToAppBoundDomains = true
        config.preferences.tabFocusesLinks = true
        config.userContentController.add(rule)
        // WebKit delegates TLS challenges for the page, while an installing
        // worker makes anonymous requests on a separate connection. Ask the
        // page to authenticate that connection using a public asset first.
        let prime = """
            void fetch('/favicon.svg', {credentials:'omit', cache:'no-store', mode:'same-origin', redirect:'error', referrerPolicy:'no-referrer'})
              .then(r => r.arrayBuffer()).catch(() => {});
            """
        config.userContentController.addUserScript(WKUserScript(source: prime, injectionTime: .atDocumentStart,
                                                                 forMainFrameOnly: true, in: .defaultClient))
        let frame = NSRect(x: 0, y: 0, width: 1220, height: 820)
        let view = WKWebView(frame: frame, configuration: config)
        web = view
        view.navigationDelegate = self
        view.uiDelegate = self
        view.allowsBackForwardNavigationGestures = false
        if !launch.probe {
            installMenu()
            let win = NSWindow(contentRect: frame, styleMask: [.titled, .resizable, .closable, .miniaturizable],
                               backing: .buffered, defer: false)
            window = win
            win.isReleasedWhenClosed = false
            win.delegate = self
            win.title = "Story Theater"
            win.contentView = view
            win.contentMinSize = NSSize(width: 400, height: 380)
            if let screen = win.screen {
                let visible = screen.visibleFrame.insetBy(dx: 14, dy: 14)
                win.setFrame(NSRect(x: visible.minX, y: visible.minY, width: min(visible.width, win.frame.width),
                                    height: min(visible.height, win.frame.height)), display: false)
            }
            win.center()
            win.makeKeyAndOrderFront(nil)
            win.makeFirstResponder(view)
            NSApp.activate()
        }
        view.load(URLRequest(url: launch.url, cachePolicy: .reloadIgnoringLocalCacheData))
    }

    private func installMenu() {
        let bar = NSMenu()
        func submenu(_ name: String) -> NSMenu {
            let item = NSMenuItem()
            let menu = NSMenu(title: name)
            bar.addItem(item)
            item.submenu = menu
            return menu
        }
        let app = submenu("Story Theater")
        app.addItem(withTitle: "Hide Story Theater", action: #selector(NSApp.hide(_:)), keyEquivalent: "h")
        app.addItem(withTitle: "Quit Story Theater", action: #selector(NSApp.terminate(_:)), keyEquivalent: "q")
        let edit = submenu("Edit")
        for (title, method, key) in [("Undo", "undo:", "z"), ("Redo", "redo:", "Z"),
                                     ("Cut", "cut:", "x"), ("Copy", "copy:", "c"),
                                     ("Paste", "paste:", "v"), ("Select All", "selectAll:", "a")] {
            edit.addItem(withTitle: title, action: NSSelectorFromString(method), keyEquivalent: key)
        }
        let view = submenu("View")
        view.addItem(withTitle: "Reload", action: #selector(reload), keyEquivalent: "r").target = self
        view.addItem(withTitle: "Back", action: #selector(back), keyEquivalent: "[").target = self
        view.addItem(withTitle: "Forward", action: #selector(forward), keyEquivalent: "]").target = self
        view.addItem(.separator())
        view.addItem(withTitle: "Zoom In", action: #selector(larger), keyEquivalent: "=").target = self
        view.addItem(withTitle: "Zoom Out", action: #selector(smaller), keyEquivalent: "-").target = self
        view.addItem(withTitle: "Actual Size", action: #selector(resetSize), keyEquivalent: "0").target = self
        let win = submenu("Window")
        win.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        win.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        for (menu, key, action) in [(view, "r", #selector(reload)), (win, "w", #selector(NSWindow.performClose(_:)))] {
            let alternate = menu.addItem(withTitle: "", action: action, keyEquivalent: key)
            alternate.keyEquivalentModifierMask = .control
            alternate.isHidden = true
            alternate.allowsKeyEquivalentWhenHidden = true
            if menu === view { alternate.target = self }
        }
        NSApp.mainMenu = bar
    }

    @objc private func larger() { if let web { web.pageZoom = min(3, web.pageZoom + 0.125) } }
    @objc private func smaller() { if let web { web.pageZoom = max(0.5, web.pageZoom - 0.125) } }
    @objc private func resetSize() { web?.pageZoom = 1 }
    @objc private func reload() { web?.reload() }
    @objc private func back() { if web?.canGoBack == true { web?.goBack() } }
    @objc private func forward() { if web?.canGoForward == true { web?.goForward() } }

    func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let approved = action.targetFrame?.isMainFrame == true && action.request.httpMethod == "GET"
            && launch.local(action.request.url) && !action.shouldPerformDownload
        // This also protects reload and cross-document Back/Forward commands.
        // React's in-document routing keeps the same editor and save queue.
        let verb = action.navigationType == .reload ? "Reload" : "Leave"
        decisionHandler(approved && mayLeaveEditor(verb) ? .allow : .cancel)
    }

    func webView(_ view: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let approved = response.isForMainFrame && launch.local(response.response.url)
            && response.response.mimeType == "text/html" && response.canShowMIMEType
        decisionHandler(approved ? .allow : .cancel)
    }

    func webView(_ view: WKWebView, didReceive challenge: URLAuthenticationChallenge,
                 completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              space.host == address, space.port == launch.port,
              let trust = space.serverTrust, launch.accepts(trust) else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        pinned = true
        completionHandler(.useCredential, URLCredential(trust: trust))
    }

    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
        guard launch.local(view.url), pinned else { fail("The local server identity could not be verified."); return }
        hasDocument = true
        if launch.probe { checkPage(attempt: 0) }
    }

    func webView(_ view: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code != NSURLErrorCancelled || !pinned {
            fail("The local service could not be verified. Check the server and its certificate.")
        }
    }

    func webView(_ view: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code != NSURLErrorCancelled { fail("The page could not load.") }
    }

    func webViewWebContentProcessDidTerminate(_ view: WKWebView) { fail("The editor process stopped.") }

    func webView(_ view: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        defer { completionHandler() }
        guard !launch.probe, frame.isMainFrame, launch.local(frame.request.url) else { return }
        let alert = NSAlert()
        alert.messageText = "Story Theater"
        alert.informativeText = message
        alert.runModal()
    }

    func webView(_ view: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        guard !launch.probe, frame.isMainFrame, launch.local(frame.request.url) else {
            completionHandler(false)
            return
        }
        let alert = NSAlert()
        alert.messageText = "Story Theater"
        alert.informativeText = message
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: "Continue")
        completionHandler(alert.runModal() == .alertSecondButtonReturn)
    }

    // The offscreen check observes only fixed booleans in a new, disposable
    // profile. It never reads text fields, sends credentials or starts a job.
    private func checkPage(attempt: Int) {
        let source = """
        (() => ({
          account: location.pathname === '/account' && !!document.querySelector('#root h1'),
          bodyReady: !!document.querySelector('#root > *'),
          signIn: !!document.querySelector('form input[type=password]'),
          titleMatches: ['Audio Performance Generator','Story Theater'].includes(document.title),
          secure: isSecureContext, serviceWorker: !!navigator.serviceWorker,
          activated: !!navigator.serviceWorker?.controller,
          locks: !!navigator.locks, indexedDB: !!window.indexedDB
        }))()
        """
        web?.evaluateJavaScript(source) { [weak self] result, _ in
            guard let self, !self.finished else { return }
            guard var report = result as? [String: Bool] else { self.fail("Cannot inspect window."); return }
            if attempt < 12 && (attempt < 2 || report["signIn"] != true || report["activated"] != true) {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in self?.checkPage(attempt: attempt + 1) }
                return
            }
            report["loaded"] = true
            report["pinned"] = self.pinned
            let required = ["account", "bodyReady", "signIn", "secure", "pinned"]
            guard required.allSatisfy({report[$0] == true}),
                  let data = try? JSONSerialization.data(withJSONObject: report, options: .sortedKeys)
            else { self.fail("Account page unavailable."); return }
            FileHandle.standardOutput.write(data + Data([10]))
            self.finish(0)
        }
    }

    private func fail(_ message: String) {
        guard !finished else { return }
        FileHandle.standardError.write(Data((message + "\n").utf8))
        if !launch.probe {
            let alert = NSAlert()
            alert.messageText = "Story Theater could not open"
            alert.informativeText = message
            alert.runModal()
        }
        finish(1)
    }

    private func finish(_ code: Int32) {
        guard !finished else { return }
        finished = true
        web?.stopLoading()
        web = nil
        cleanRules()
        exit(code)
    }
}

@main private struct StoryTheater {
    @MainActor static func main() {
        guard let launch = Launch(Array(CommandLine.arguments.dropFirst())) else {
            FileHandle.standardError.write(Data("Expected an HTTPS loopback account URL, public leaf certificate and either --profile UUID or --probe.\n".utf8))
            exit(64)
        }
        let delegate = Window(launch)
        let app = NSApplication.shared
        app.setActivationPolicy(launch.probe ? .prohibited : .regular)
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }
}
