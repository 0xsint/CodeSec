"""Tools Vix can use. Data generation, evaluation and the app all share this file,
so the model sees exactly the same tool behaviour in training and in real use."""
import http.client
import os
import subprocess
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from . import assets, runners
from .assets import SOUNDS, STYLES

TOOLS = {
    "list_files": ([], "List the files in the workspace."),
    "read_file": (["path"], "Read a text file."),
    "write_file": (["path", "content"], "Create or overwrite a file."),
    "edit_file": (["path", "old_text", "new_text"], "Replace old_text, which must occur exactly once."),
    "run_file": (["path"], "Run a Python, JavaScript, TypeScript, Java, C#, shell or other code file and return its output."),
    "start_app": (["path"], "Start a server or window app that keeps running."),
    "check_url": (["url"], "Read a http://localhost page from an app you started."),
    "stop_app": ([], "Stop the apps you started."),
    "make_image": (["path", "style", "prompt"], "Draw a .png. style is sprite, icon, background or picture."),
    "make_sound": (["path", "sound"], "Make a .wav. sound is " + ", ".join(SOUNDS[:-1]) + f" or {SOUNDS[-1]}."),
}
EDITS = {"write_file", "edit_file", "make_image", "make_sound"}
NEEDS_APPROVAL = EDITS | {"run_file", "start_app"}
MAX_OUTPUT = 4000
SKIP_DIRS = {"__pycache__", ".git", ".venv", "venv", "node_modules"}


class Workspace:
    start_seconds = 3  # how long start_app watches for an early crash

    def __init__(self, root, draw=assets.draw):
        self.root = Path(root).resolve()
        self.apps = []
        self.draw = draw  # replaced by a blank-picture stub for data generation and tests

    def _path(self, rel):
        p = (self.root / rel).resolve()
        if p != self.root and self.root not in p.parents:
            raise ValueError("path is outside the workspace")
        return p

    def execute(self, name, args):
        """Return (output, is_error). Never raises for bad model input."""
        if name not in TOOLS:
            return f"Error: unknown tool {name!r}", True
        missing = [a for a in TOOLS[name][0] if a not in args]
        if missing:
            return f"Error: missing argument {', '.join(missing)}", True
        try:
            return getattr(self, name)(**{a: args[a] for a in TOOLS[name][0]})
        except (OSError, ValueError) as e:
            msg = e.strerror if isinstance(e, OSError) and e.strerror else str(e)
            return f"Error: {msg}", True

    def list_files(self):
        out = []
        for d, dirs, files in os.walk(self.root):
            dirs[:] = sorted(x for x in dirs if x not in SKIP_DIRS)
            for f in sorted(files):
                out.append((Path(d) / f).relative_to(self.root).as_posix())
                if len(out) >= 200:
                    return "\n".join(out) + "\n(more files not shown)", False
        return "\n".join(out) or "(empty)", False

    def read_file(self, path):
        text = self._path(path).read_text(encoding="utf-8", errors="replace")
        if len(text) > MAX_OUTPUT:
            text = text[:MAX_OUTPUT] + "\n(truncated)"
        return text or "(empty file)", False

    def _writable(self, path):
        p = self._path(path)
        if ".git" in (x.lower() for x in p.relative_to(self.root).parts):
            raise ValueError("Git's own files can't be changed")  # hooks there could run code later
        return p

    def write_file(self, path, content):
        p = self._writable(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8", newline="\n")
        return f"Wrote {path}", False

    def edit_file(self, path, old_text, new_text):
        p = self._writable(path)
        text = p.read_text(encoding="utf-8")
        n = text.count(old_text) if old_text else 0
        if n != 1:
            return f"Error: old_text occurs {n} times, expected exactly 1", True
        if old_text == new_text:
            return "Error: new_text is the same as old_text, so nothing changed", True
        p.write_text(text.replace(old_text, new_text), encoding="utf-8", newline="\n")
        return f"Edited {path}", False

    def run_file(self, path):
        p = self._path(path)
        if not p.is_file():
            return "Error: No such file", True
        try:
            code, out = runners.run(p, self.root)
        except subprocess.TimeoutExpired as e:
            return f"Error: timed out after {e.timeout:.0f}s. Use start_app for servers and windows.", True
        out = self._tidy(out)
        return f"exit code {code}" + (f"\n{out}" if out else ""), code != 0

    def _tidy(self, out):
        for root in (str(self.root) + os.sep, self.root.as_posix() + "/"):
            out = out.replace(root, "")
        out = out.strip()
        return "(truncated)\n" + out[-MAX_OUTPUT:] if len(out) > MAX_OUTPUT else out

    def start_app(self, path):
        p = self._path(path)
        if not p.is_file():
            return "Error: No such file", True
        for old in [a for a in self.apps if a.path == p]:  # restarting replaces the old copy
            old.stop()
            self.apps.remove(old)
        app = runners.App(p, self.root)
        app.path = p
        code = app.wait(self.start_seconds)
        out = self._tidy(app.output())
        if code is not None:
            return f"It stopped by itself with exit code {code}" + (f"\n{out}" if out else ""), code != 0
        self.apps.append(app)
        return "Running" + (f"\n{out}" if out else ""), False

    def check_url(self, url):
        parts = urllib.parse.urlsplit(url)
        if parts.scheme != "http" or parts.hostname not in ("localhost", "127.0.0.1"):
            return "Error: only http://localhost addresses are allowed", True
        if not any(a.wait(0) is None for a in self.apps):
            return "Error: no app is running, use start_app first", True

        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *a):
                return None
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)
        try:
            with opener.open(url.replace("//localhost", "//127.0.0.1", 1), timeout=5) as r:
                status, body = r.status, r.read(MAX_OUTPUT)
        except urllib.error.HTTPError as e:
            status, body = e.code, e.read(MAX_OUTPUT)
        except (OSError, http.client.HTTPException) as e:
            return f"Error: could not connect ({getattr(e, 'reason', e)})", True
        return f"status {status}\n{body.decode('utf-8', 'replace')}".strip(), status >= 400

    def stop_app(self):
        n = sum(a.wait(0) is None for a in self.apps)
        for a in self.apps:
            a.stop()
        self.apps.clear()
        return (f"Stopped {n} app{'s' * (n != 1)}" if n else "Nothing was running"), False

    def _asset_path(self, path, ext):
        if not path.lower().endswith(ext):
            raise ValueError(f"path must end in {ext}")
        p = self._writable(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        return p

    def make_image(self, path, style, prompt):
        if style not in STYLES:
            return f"Error: style must be one of: {', '.join(STYLES)}", True
        p = self._asset_path(path, ".png")
        img = self.draw(style, prompt)
        img.save(p)
        clear = ""
        if STYLES[style][3]:
            cut = img.mode == "RGBA" and img.getchannel("A").getextrema()[0] == 0
            clear = ", transparent background" if cut else ", background not removed"
        return f"Saved {path} ({img.width}x{img.height}{clear})", False

    def make_sound(self, path, sound):
        p = self._asset_path(path, ".wav")
        return f"Saved {path} ({assets.save_sound(p, sound):.2f} seconds)", False


def blank_image(style, prompt):
    from PIL import Image
    return Image.new("RGBA", STYLES[style][2])
