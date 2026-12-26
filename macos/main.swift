import Cocoa
import Darwin
import Foundation
import WebKit

private let hierarchyHost = "127.0.0.1"
private let hierarchyPort = 4317
private let hierarchyBaseURL = URL(string: "http://\(hierarchyHost):\(hierarchyPort)")!
private let hierarchyHealthURL = URL(string: "http://\(hierarchyHost):\(hierarchyPort)/api/v1/health")!
private let probeTimeoutSeconds: TimeInterval = 0.8
private let startupTimeoutSeconds: TimeInterval = 20.0
private let pollIntervalSeconds: TimeInterval = 0.25

private func htmlEscape(_ text: String) -> String {
    text
        .replacingOccurrences(of: "&", with: "&amp;")
        .replacingOccurrences(of: "<", with: "&lt;")
        .replacingOccurrences(of: ">", with: "&gt;")
        .replacingOccurrences(of: "\"", with: "&quot;")
        .replacingOccurrences(of: "'", with: "&#39;")
}

private func parseSemver(_ raw: String) -> (Int, Int, Int) {
    let trimmed = raw.hasPrefix("v") || raw.hasPrefix("V") ? String(raw.dropFirst()) : raw
    let parts = trimmed.split(separator: ".", maxSplits: 3, omittingEmptySubsequences: false)
    func numeric(_ part: Substring) -> Int {
        Int(part.prefix { $0.isNumber }) ?? 0
    }
    return (
        parts.count > 0 ? numeric(parts[0]) : 0,
        parts.count > 1 ? numeric(parts[1]) : 0,
        parts.count > 2 ? numeric(parts[2]) : 0
    )
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var statusItem: NSStatusItem?
    private var serverProcess: Process?
    private var ownsServer = false
    private var isStoppingServer = false
    private var didShutdown = false
    private var healthTimer: Timer?
    private var probeInFlight = false
    private var startupDeadline = Date()
    private var logHandle: FileHandle?
    private var sigtermSource: DispatchSourceSignal?
    private var sigintSource: DispatchSourceSignal?
    private var lastErrorText = ""

    private lazy var probeSession: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = probeTimeoutSeconds
        cfg.timeoutIntervalForResource = probeTimeoutSeconds
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: cfg)
    }()

    private var hierarchyHomeDir: URL {
        if let raw = ProcessInfo.processInfo.environment["HIERARCHY_HOME"]?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !raw.isEmpty {
            return URL(fileURLWithPath: (raw as NSString).expandingTildeInPath, isDirectory: true)
        }
        return FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".hierarchy", isDirectory: true)
    }

    private var logFileURL: URL {
        hierarchyHomeDir.appendingPathComponent("app_server.log")
    }

    private func resolveProjectDir() -> URL {
        let fm = FileManager.default
        var candidates: [URL] = []
        if let resURL = Bundle.main.resourceURL {
            candidates.append(resURL.appendingPathComponent("app", isDirectory: true))
        }
        if let envDir = ProcessInfo.processInfo.environment["HIERARCHY_PROJECT_DIR"]?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !envDir.isEmpty {
            candidates.append(URL(fileURLWithPath: (envDir as NSString).expandingTildeInPath, isDirectory: true))
        }
        if let baked = Bundle.main.infoDictionary?["HierarchyProjectDir"] as? String,
           !baked.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            candidates.append(URL(fileURLWithPath: (baked as NSString).expandingTildeInPath, isDirectory: true))
        }
        let cwd = URL(fileURLWithPath: fm.currentDirectoryPath, isDirectory: true)
        candidates.append(cwd)
        let bundleParent = Bundle.main.bundleURL.deletingLastPathComponent()
        candidates.append(bundleParent)
        for candidate in candidates {
            let resolved = candidate.resolvingSymlinksInPath()
            if fm.fileExists(atPath: resolved.appendingPathComponent("server/index.js").path) {
                return resolved
            }
        }
        return bundleParent.resolvingSymlinksInPath()
    }

    private func discoverNodeBinary() -> String? {
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser.path
        let env = ProcessInfo.processInfo.environment
        var candidates: [String] = []

        if let baked = Bundle.main.infoDictionary?["HierarchyNodePath"] as? String,
           !baked.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            candidates.append(baked.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        if let envNode = env["HIERARCHY_NODE"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !envNode.isEmpty {
            candidates.append(envNode)
        }
        candidates.append("\(home)/.local/bin/node")
        candidates.append("\(home)/.volta/bin/node")
        candidates.append("\(home)/.asdf/shims/node")
        candidates.append("\(home)/.local/share/mise/shims/node")
        candidates.append("\(home)/.fnm/current/bin/node")
        candidates.append("\(home)/.nodenv/shims/node")
        candidates.append("/opt/homebrew/bin/node")
        candidates.append("/usr/local/bin/node")

        let nvmDir = "\(home)/.nvm/versions/node"
        if let versions = try? fm.contentsOfDirectory(atPath: nvmDir) {
            for version in versions.sorted(by: { parseSemver($0) > parseSemver($1) }) {
                candidates.append("\(nvmDir)/\(version)/bin/node")
            }
        }
        if let pathEnv = env["PATH"] {
            for dir in pathEnv.split(separator: ":") {
                let trimmed = String(dir).trimmingCharacters(in: .whitespaces)
                if !trimmed.isEmpty {
                    candidates.append((trimmed as NSString).appendingPathComponent("node"))
                }
            }
        }

        var seen = Set<String>()
        for candidate in candidates {
            let expanded = (candidate as NSString).expandingTildeInPath
            guard !expanded.isEmpty, seen.insert(expanded).inserted else { continue }
            if fm.isExecutableFile(atPath: expanded) {
                return expanded
            }
        }
        return nil
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let bundleId = Bundle.main.bundleIdentifier ?? "local.hierarchy.desktop"
        let myPid = ProcessInfo.processInfo.processIdentifier
        if let existing = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
            .first(where: { $0.processIdentifier != myPid }) {
            if #available(macOS 14.0, *) {
                existing.activate()
            }
            NSApp.terminate(nil)
            return
        }

        NSApp.appearance = NSAppearance(named: .darkAqua)
        setupMenuBar()
        setupStatusBarItem()
        installSignalHandlers()
        createMainWindow()
        startBackend()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    func applicationWillTerminate(_ notification: Notification) {
        shutdownOnce()
    }

    func windowWillClose(_ notification: Notification) {
        healthTimer?.invalidate()
        healthTimer = nil
    }

    private func installSignalHandlers() {
        signal(SIGTERM, SIG_IGN)
        signal(SIGINT, SIG_IGN)
        let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        term.setEventHandler { [weak self] in
            self?.shutdownOnce()
            NSApp.terminate(nil)
        }
        term.resume()
        sigtermSource = term
        let intSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
        intSource.setEventHandler { [weak self] in
            self?.shutdownOnce()
            NSApp.terminate(nil)
        }
        intSource.resume()
        sigintSource = intSource
    }

    private func setupMenuBar() {
        let mainMenu = NSMenu()

        let appItem = NSMenuItem()
        mainMenu.addItem(appItem)
        let appMenu = NSMenu(title: "Hierarchy")
        appMenu.addItem(
            withTitle: "About Hierarchy",
            action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)),
            keyEquivalent: ""
        )
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Reload", action: #selector(reloadPage), keyEquivalent: "r")
        appMenu.addItem(withTitle: "Restart Server", action: #selector(restartBackend), keyEquivalent: "R")
        appMenu.addItem(withTitle: "Open in Default Browser", action: #selector(openInBrowser), keyEquivalent: "o")
        appMenu.addItem(withTitle: "Open Server Log", action: #selector(openServerLog), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(
            withTitle: "Quit Hierarchy",
            action: #selector(NSApplication.terminate(_:)),
            keyEquivalent: "q"
        )
        appItem.submenu = appMenu

        let editItem = NSMenuItem()
        mainMenu.addItem(editItem)
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu

        let windowItem = NSMenuItem()
        mainMenu.addItem(windowItem)
        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(
            withTitle: "Minimize",
            action: #selector(NSWindow.performMiniaturize(_:)),
            keyEquivalent: "m"
        )
        windowMenu.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windowMenu.addItem(
            withTitle: "Close",
            action: #selector(NSWindow.performClose(_:)),
            keyEquivalent: "w"
        )
        windowItem.submenu = windowMenu

        NSApp.mainMenu = mainMenu
        NSApp.windowsMenu = windowMenu
    }

    private func setupStatusBarItem() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = item.button {
            if let img = NSImage(systemSymbolName: "circle.hexagongrid", accessibilityDescription: "Hierarchy") {
                img.isTemplate = true
                button.image = img
            } else {
                button.title = "H"
            }
            button.toolTip = "Hierarchy MCP Monitor"
        }
        let menu = NSMenu()
        menu.addItem(withTitle: "Show Hierarchy", action: #selector(showMainWindow), keyEquivalent: "")
        menu.addItem(withTitle: "Open in Default Browser", action: #selector(openInBrowser), keyEquivalent: "")
        menu.addItem(.separator())
        menu.addItem(withTitle: "Restart Server", action: #selector(restartBackend), keyEquivalent: "")
        menu.addItem(withTitle: "Open Server Log", action: #selector(openServerLog), keyEquivalent: "")
        menu.addItem(.separator())
        menu.addItem(withTitle: "Quit Hierarchy", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        item.menu = menu
        statusItem = item
    }

    @objc private func showMainWindow() {
        if let window {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        }
    }

    private func createMainWindow() {
        let frame = NSRect(x: 0, y: 0, width: 1440, height: 920)
        let window = NSWindow(
            contentRect: frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "Hierarchy"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.titlebarSeparatorStyle = .none
        window.isMovableByWindowBackground = true
        window.minSize = NSSize(width: 980, height: 640)
        window.isReleasedWhenClosed = false
        window.backgroundColor = NSColor(red: 0.025, green: 0.035, blue: 0.06, alpha: 1.0)
        window.delegate = self
        window.center()
        window.setFrameAutosaveName("HierarchyMainWindow")

        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        config.userContentController.add(self, name: "hierarchyApp")
        let webView = WKWebView(frame: contentRect(for: frame, window: window), configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        window.contentView = webView

        self.window = window
        self.webView = webView
        showStatusPage(title: "Starting Hierarchy", message: "Launching local engine on \(hierarchyBaseURL.absoluteString)…")
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func contentRect(for frame: NSRect, window: NSWindow) -> NSRect {
        NSRect(x: 0, y: 0, width: frame.width, height: frame.height)
    }

    private func showStatusPage(title: String, message: String, allowRetry: Bool = false) {
        let actionsHTML = allowRetry ? """
            <div class="actions">
              <button class="btn primary" onclick="window.webkit.messageHandlers.hierarchyApp.postMessage('startServer')">Start Server</button>
              <button class="btn secondary" onclick="window.webkit.messageHandlers.hierarchyApp.postMessage('openLog')">Open Server Log</button>
            </div>
        """ : ""
        let html = """
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <style>
            html, body {
              margin: 0; width: 100%; height: 100%;
              background: radial-gradient(circle at 50% 35%, #182342 0%, #0b1020 60%, #060912 100%);
              color: #eef2ff;
              font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif;
              display: flex; align-items: center; justify-content: center;
            }
            .card {
              max-width: 560px; padding: 30px 34px; border-radius: 18px;
              border: 1px solid rgba(226, 232, 240, 0.14);
              background: rgba(15, 22, 38, 0.84);
              box-shadow: 0 24px 70px rgba(0, 0, 0, 0.55);
              text-align: center;
            }
            h1 { margin: 0 0 10px; font-size: 20px; font-weight: 700; letter-spacing: -0.01em; }
            p { margin: 0; color: #b4c0d9; font-size: 13px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; }
            .actions { margin-top: 20px; display: flex; gap: 10px; justify-content: center; }
            .btn {
              appearance: none; border-radius: 10px; padding: 9px 18px;
              font-size: 13px; font-weight: 600; cursor: pointer;
              transition: background 140ms ease, border-color 140ms ease, transform 100ms ease;
            }
            .btn:active { transform: translateY(1px); }
            .btn.primary {
              background: rgba(52, 211, 153, 0.22);
              border: 1px solid rgba(52, 211, 153, 0.55);
              color: #ecfdf5;
            }
            .btn.primary:hover { background: rgba(52, 211, 153, 0.34); }
            .btn.secondary {
              background: rgba(255, 255, 255, 0.06);
              border: 1px solid rgba(226, 232, 240, 0.16);
              color: #d8e1f4;
            }
            .btn.secondary:hover { background: rgba(255, 255, 255, 0.12); }
          </style>
        </head>
        <body>
          <div class="card">
            <h1>\(htmlEscape(title))</h1>
            <p>\(htmlEscape(message))</p>
            \(actionsHTML)
          </div>
        </body>
        </html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "hierarchyApp" else { return }
        if let action = message.body as? String {
            switch action {
            case "startServer", "restartServer":
                restartBackend()
            case "openLog":
                openServerLog()
            default:
                break
            }
            return
        }
        guard let payload = message.body as? [String: Any],
              let action = payload["action"] as? String else { return }
        let requestId = payload["requestId"] ?? ""
        let showHidden = (payload["showHidden"] as? Bool) ?? false
        let promptText = payload["prompt"] as? String
        switch action {
        case "pickProjectFolder":
            presentNativePicker(action: action, requestId: requestId, showHidden: showHidden, prompt: promptText)
        case "pickAttachments":
            presentNativePicker(action: action, requestId: requestId, showHidden: showHidden, prompt: promptText)
        default:
            break
        }
    }

    private func presentNativePicker(action: String, requestId: Any, showHidden: Bool = false, prompt: String? = nil) {
        let panel = NSOpenPanel()
        let isFolderPicker = action == "pickProjectFolder"
        panel.canChooseDirectories = isFolderPicker || action == "pickAttachments"
        panel.canChooseFiles = action == "pickAttachments"
        panel.allowsMultipleSelection = action == "pickAttachments"
        panel.showsHiddenFiles = showHidden
        if let prompt, !prompt.isEmpty {
            panel.prompt = prompt
        } else {
            panel.prompt = isFolderPicker ? "Link Folder" : "Attach"
        }

        let finish: (NSApplication.ModalResponse) -> Void = { [weak self] response in
            let urls = response == .OK ? panel.urls : []
            let paths: [String] = urls.map { url in
                if action == "pickAttachments" && url.hasDirectoryPath && !url.path.hasSuffix("/") {
                    return url.path + "/"
                }
                return url.path
            }
            self?.resolveNativePicker(requestId: requestId, paths: paths)
        }
        if let window = self.window, window.isVisible {
            panel.beginSheetModal(for: window, completionHandler: finish)
        } else {
            finish(panel.runModal())
        }
    }

    private func resolveNativePicker(requestId: Any, paths: [String]) {
        let safeRequestId: Any
        if let text = requestId as? String {
            safeRequestId = text
        } else if let number = requestId as? NSNumber {
            safeRequestId = number
        } else {
            safeRequestId = NSNull()
        }
        let payload: [Any] = [safeRequestId, paths]
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        let script = "window.__hierarchyNativePickerResolve?.(...\(json));"
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(script, completionHandler: nil)
        }
    }

    @objc private func reloadPage() {
        if webView.url?.host != hierarchyHost {
            restartBackend()
        } else {
            webView.reload()
        }
    }

    @objc private func restartBackend() {
        guard !didShutdown else { return }
        stopOwnedServerProcess()
        showStatusPage(title: "Starting Hierarchy", message: "Launching local engine on \(hierarchyBaseURL.absoluteString)…")
        startBackend()
    }

    @objc private func openInBrowser() {
        NSWorkspace.shared.open(hierarchyBaseURL)
    }

    @objc private func openServerLog() {
        let fm = FileManager.default
        if !fm.fileExists(atPath: logFileURL.path) {
            try? fm.createDirectory(at: hierarchyHomeDir, withIntermediateDirectories: true)
            fm.createFile(atPath: logFileURL.path, contents: Data())
        }
        NSWorkspace.shared.open(logFileURL)
    }

    private func probeHealth(completion: @escaping @MainActor (Bool) -> Void) {
        var request = URLRequest(url: hierarchyHealthURL)
        request.timeoutInterval = probeTimeoutSeconds
        request.cachePolicy = .reloadIgnoringLocalCacheData
        let task = probeSession.dataTask(with: request) { data, response, error in
            var healthy = false
            if error == nil,
               let http = response as? HTTPURLResponse,
               http.statusCode == 200,
               let data,
               let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                healthy = (object["ok"] as? Bool) == true
            }
            DispatchQueue.main.async {
                completion(healthy)
            }
        }
        task.resume()
    }

    private var serverPidFileURL: URL {
        hierarchyHomeDir.appendingPathComponent("server.pid")
    }

    private func runQuickShell(_ launchPath: String, args: [String]) -> String {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: launchPath)
        p.arguments = args
        let pipe = Pipe()
        p.standardOutput = pipe
        p.standardError = FileHandle.nullDevice
        do {
            try p.run()
            p.waitUntilExit()
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            return String(data: data, encoding: .utf8) ?? ""
        } catch {
            return ""
        }
    }

    private func isHierarchyServerPid(_ pid: pid_t) -> Bool {
        guard pid > 1, pid != getpid() else { return false }
        let cmd = runQuickShell("/bin/ps", args: ["-p", "\(pid)", "-o", "command="])
        return cmd.contains("server/index.js") && cmd.lowercased().contains("hierarchy")
    }

    private func terminatePidCleanly(_ pid: pid_t) {
        guard isHierarchyServerPid(pid) else { return }
        kill(pid, SIGTERM)
        let deadline = Date().addingTimeInterval(1.0)
        while Date() < deadline {
            if kill(pid, 0) != 0 { return }
            usleep(40_000)
        }
        kill(pid, SIGKILL)
        let killDeadline = Date().addingTimeInterval(0.4)
        while Date() < killDeadline {
            if kill(pid, 0) != 0 { return }
            usleep(25_000)
        }
    }

    private func terminateOrphanHierarchyServersOnPort() {
        var candidatePids = Set<pid_t>()
        if let rawPid = try? String(contentsOf: serverPidFileURL, encoding: .utf8) {
            if let pid = pid_t(rawPid.trimmingCharacters(in: .whitespacesAndNewlines)), pid > 1 {
                candidatePids.insert(pid)
            }
        }
        let lsofOut = runQuickShell("/usr/sbin/lsof", args: ["-nP", "-tiTCP:\(hierarchyPort)", "-sTCP:LISTEN"])
        for line in lsofOut.split(separator: "\n") {
            if let pid = pid_t(line.trimmingCharacters(in: .whitespacesAndNewlines)), pid > 1 {
                candidatePids.insert(pid)
            }
        }
        for pid in candidatePids {
            terminatePidCleanly(pid)
        }
        try? FileManager.default.removeItem(at: serverPidFileURL)
    }

    private func startBackend() {
        guard !didShutdown else { return }
        // Reclaim port 4317 if an old/orphan Hierarchy server survived closing a previous app instance.
        terminateOrphanHierarchyServersOnPort()
        spawnServer()
    }

    private func spawnServer() {
        guard !didShutdown else { return }
        let fm = FileManager.default
        let projectDir = resolveProjectDir()
        let serverEntry = projectDir.appendingPathComponent("server/index.js")
        guard fm.fileExists(atPath: serverEntry.path) else {
            showStatusPage(
                title: "Hierarchy server not found",
                message: "Could not find \(serverEntry.path).\nSet HierarchyProjectDir or launch from the repo.",
                allowRetry: true
            )
            return
        }
        guard let nodePath = discoverNodeBinary() else {
            showStatusPage(
                title: "Node.js not found",
                message: "Could not find Node.js. Checked ~/.local/bin/node, Homebrew, /usr/local, nvm, and PATH.",
                allowRetry: true
            )
            return
        }

        do {
            try fm.createDirectory(at: hierarchyHomeDir, withIntermediateDirectories: true)
        } catch {
            showStatusPage(title: "Could not create Hierarchy home", message: error.localizedDescription, allowRetry: true)
            return
        }
        fm.createFile(atPath: logFileURL.path, contents: Data())
        logHandle = try? FileHandle(forWritingTo: logFileURL)

        let process = Process()
        process.executableURL = URL(fileURLWithPath: nodePath)
        process.currentDirectoryURL = projectDir
        process.arguments = [serverEntry.path]
        var env = ProcessInfo.processInfo.environment
        env["HIERARCHY_HOST"] = hierarchyHost
        env["HIERARCHY_PORT"] = String(hierarchyPort)
        let nodeDir = (nodePath as NSString).deletingLastPathComponent
        let existingPath = env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
        var pathParts: [String] = []
        func addPathDir(_ dir: String) {
            let expanded = (dir as NSString).expandingTildeInPath
            if !expanded.isEmpty && !pathParts.contains(expanded) {
                pathParts.append(expanded)
            }
        }
        addPathDir(nodeDir)
        addPathDir("~/.local/bin")
        addPathDir("~/.opencode/bin")
        addPathDir("~/.volta/bin")
        addPathDir("~/.cargo/bin")
        addPathDir("/opt/homebrew/bin")
        addPathDir("/usr/local/bin")
        for part in existingPath.split(separator: ":") {
            let dir = String(part)
            if !dir.isEmpty && !pathParts.contains(dir) {
                pathParts.append(dir)
            }
        }
        env["PATH"] = pathParts.isEmpty ? existingPath : pathParts.joined(separator: ":")
        process.environment = env
        if let logHandle {
            process.standardOutput = logHandle
            process.standardError = logHandle
        }

        process.terminationHandler = { [weak self] finished in
            Task { @MainActor in
                guard let self,
                      self.serverProcess === finished,
                      !self.isStoppingServer,
                      !self.didShutdown else { return }
                self.serverProcess = nil
                self.ownsServer = false
                self.healthTimer?.invalidate()
                self.healthTimer = nil
                let tail = self.readLogTail(fallback: "Hierarchy server exited with code \(finished.terminationStatus).")
                self.showStatusPage(title: "Hierarchy server stopped", message: tail, allowRetry: true)
            }
        }

        do {
            try process.run()
        } catch {
            try? logHandle?.close()
            logHandle = nil
            showStatusPage(title: "Could not launch Hierarchy server", message: error.localizedDescription, allowRetry: true)
            return
        }

        serverProcess = process
        ownsServer = true
        startupDeadline = Date().addingTimeInterval(startupTimeoutSeconds)
        pollUntilReady()
    }

    private func pollUntilReady() {
        healthTimer?.invalidate()
        probeInFlight = false
        healthTimer = Timer.scheduledTimer(
            timeInterval: pollIntervalSeconds,
            target: self,
            selector: #selector(pollBackend),
            userInfo: nil,
            repeats: true
        )
        pollBackend()
    }

    @objc private func pollBackend() {
        guard !didShutdown, ownsServer, serverProcess?.isRunning == true else {
            healthTimer?.invalidate()
            healthTimer = nil
            return
        }
        if Date() > startupDeadline {
            healthTimer?.invalidate()
            healthTimer = nil
            let tail = readLogTail(fallback: "Timed out waiting for \(hierarchyBaseURL.absoluteString).")
            stopOwnedServerProcess()
            showStatusPage(title: "Hierarchy server timed out", message: tail, allowRetry: true)
            return
        }
        guard !probeInFlight else { return }
        probeInFlight = true
        probeHealth { [weak self] healthy in
            guard let self else { return }
            self.probeInFlight = false
            guard !self.didShutdown, self.ownsServer, self.serverProcess?.isRunning == true else { return }
            if healthy {
                self.healthTimer?.invalidate()
                self.healthTimer = nil
                self.loadApp()
            }
        }
    }

    private func readLogTail(fallback: String) -> String {
        if let text = try? String(contentsOf: logFileURL, encoding: .utf8), !text.isEmpty {
            return String(text.suffix(1800))
        }
        return fallback
    }

    private func loadApp() {
        guard !didShutdown else { return }
        webView.load(URLRequest(url: hierarchyBaseURL))
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        if let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
            if url.host == hierarchyHost && url.port == hierarchyPort {
                decisionHandler(.allow)
            } else {
                NSWorkspace.shared.open(url)
                decisionHandler(.cancel)
            }
            return
        }
        if url.scheme?.lowercased() == "about" || url.scheme?.lowercased() == "data" {
            decisionHandler(.allow)
            return
        }
        NSWorkspace.shared.open(url)
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        let finish: (NSApplication.ModalResponse) -> Void = { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
        if let window = self.window, window.isVisible {
            panel.beginSheetModal(for: window, completionHandler: finish)
        } else {
            finish(panel.runModal())
        }
    }

    private func stopOwnedServerProcess() {
        healthTimer?.invalidate()
        healthTimer = nil
        guard ownsServer, let process = serverProcess else {
            try? logHandle?.close()
            logHandle = nil
            return
        }
        isStoppingServer = true
        defer { isStoppingServer = false }
        if process.isRunning {
            let pid = process.processIdentifier
            process.terminate()
            let termDeadline = Date().addingTimeInterval(1.5)
            while process.isRunning && Date() < termDeadline {
                usleep(50_000)
            }
            if process.isRunning {
                kill(pid, SIGKILL)
                let killDeadline = Date().addingTimeInterval(0.5)
                while process.isRunning && Date() < killDeadline {
                    usleep(25_000)
                }
            }
        }
        if !process.isRunning {
            process.waitUntilExit()
        }
        serverProcess = nil
        ownsServer = false
        try? logHandle?.close()
        logHandle = nil
    }

    private func shutdownOnce() {
        guard !didShutdown else { return }
        didShutdown = true
        sigtermSource?.cancel()
        sigtermSource = nil
        sigintSource?.cancel()
        sigintSource = nil
        stopOwnedServerProcess()
        // Guarantee no Hierarchy server process stays listening on 4317 after closing the app.
        terminateOrphanHierarchyServersOnPort()
    }
}

MainActor.assumeIsolated {
    let application = NSApplication.shared
    let delegate = AppDelegate()
    application.delegate = delegate
    application.setActivationPolicy(.regular)
    application.run()
}
