"""Verify two fresh processes with different TLS leaves and an isolated test profile."""
import contextlib
import os
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
import test_window  # noqa: E402


def compile_app(folder, source):
    contents = folder / "Window.app" / "Contents"
    binary = contents / "MacOS" / "StoryTheater"
    binary.parent.mkdir(parents=True, exist_ok=True)
    plist = (ROOT / "Info.plist").read_text().replace("local.storytheater.window", "local.storytheater.synthetic")
    (contents / "Info.plist").write_text(plist)
    swift = folder / "Check.swift"
    swift.write_text(source)
    subprocess.run(["/usr/bin/xcrun", "swiftc", "-parse-as-library", "-target", "arm64-apple-macosx14.0",
                    "-module-cache-path", str(folder / "module-cache"), str(swift), "-o", str(binary)], check=True)
    subprocess.run(["/usr/bin/codesign", "--force", "--sign", "-", "--timestamp=none", str(contents.parent)], check=True)
    return binary


@contextlib.contextmanager
def profile(folder):
    ident = str(uuid.uuid4())
    source = (ROOT / "Window.swift").read_text()
    assert source.count("profile = nil") == 1
    source = source.replace("profile = nil", f'profile = UUID(uuidString: "{ident}")')
    test_window.APP = compile_app(folder, source)
    cleanup = """
import AppKit
import WebKit
@MainActor final class Cleanup: NSObject, NSApplicationDelegate {
    private var view: WKWebView?
    func applicationDidFinishLaunching(_ notification: Notification) {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        view = WKWebView(frame: .zero, configuration: config)
        view?.loadHTMLString("<html/>",baseURL:nil)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
            WKWebsiteDataStore.remove(forIdentifier: UUID(uuidString: "PROFILE_ID")!) { error in
                exit(error == nil ? 0 : 1)
            }
        }
    }
}
@main struct Main {
    @MainActor static func main() {
        let cleanup = Cleanup()
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        app.delegate = cleanup
        withExtendedLifetime(cleanup) { app.run() }
    }
}
""".replace("PROFILE_ID", ident)
    remove = compile_app(folder / "discard", cleanup)
    try:
        yield
    finally:
        subprocess.run([str(remove)], timeout=15, check=True)
        print("Discarded dedicated disposable profile.")


def run():
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix=".build-", dir=ROOT) as tmp, profile(Path(tmp)):
        folder = Path(tmp)
        first, ctx = test_window.certificate(folder, "first")
        second, renewed = test_window.certificate(folder, "renewed")
        current = ctx
        ctx.sni_callback = lambda socket, *args: setattr(socket, "context", current)

        def html():
            return """<!doctype html><html><head><title>Audio Performance Generator</title></head>
<body><div id="root"><h1>Account</h1><form><input type="password">
<button type="submit">Sign in</button></form></div>
<script>
(async () => {
    await navigator.serviceWorker.register('/story-worker.js');
    const req = indexedDB.open('synthetic', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('test');
    req.onsuccess = () => {
        const tx = req.result.transaction('test', 'readwrite');
        const store = tx.objectStore('test');
        let found = false;
        const lookup = store.get('sample');
        lookup.onsuccess = () => { found = lookup.result === 'ok'; store.put('ok', 'sample'); };
        tx.oncomplete = () => { req.result.close(); fetch(found ? '/found' : '/created'); };
    };
})()
</script></body></html>"""
        with test_window.service(ctx, html) as (url, visited):
            assert test_window.window(url, first, True)["activated"]
            assert "/created" in visited and "/found" not in visited
            current = renewed
            previous = visited.copy()
            test_window.window(url, first, False)
            assert previous == visited
            assert test_window.window(url, second, True)["activated"]
            assert visited.count("/found") == visited.count("/created") == 1
            print("Rotated leaf checked. Public worker active and synthetic IndexedDB record reopened.")


if __name__ == "__main__":
    run()
