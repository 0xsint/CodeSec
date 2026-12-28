"""How to run a file in each language, using whatever is installed on this computer."""
import os
import shutil
import signal
import subprocess
import sys
import tempfile
from pathlib import Path


def find_bash():
    """On Windows prefer Git's bash: System32's bash.exe starts WSL instead."""
    if sys.platform != "win32":
        return shutil.which("bash")
    git = shutil.which("git")
    for up in Path(git).resolve().parents if git else ():
        if (up / "bin" / "bash.exe").exists():
            return str(up / "bin" / "bash.exe")
    default = Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "Git" / "bin" / "bash.exe"
    return str(default) if default.exists() else None


# extension: (language, program, arguments before the file)
DIRECT = {
    ".py": ("Python", sys.executable.replace("pythonw.exe", "python.exe"), []),
    ".js": ("JavaScript", "node", []), ".mjs": ("JavaScript", "node", []), ".cjs": ("JavaScript", "node", []),
    ".ts": ("TypeScript", "node", ["--disable-warning=ExperimentalWarning"]),
    ".java": ("Java", "java", []), ".cs": ("C#", "dotnet", ["run"]), ".sh": ("shell", "bash", []),
    ".php": ("PHP", "php", []), ".rb": ("Ruby", "ruby", []), ".go": ("Go", "go", ["run"]),
    ".pl": ("Perl", "perl", []), ".r": ("R", "Rscript", []), ".jl": ("Julia", "julia", []), ".dart": ("Dart", "dart", ["run"]),
    ".kts": ("Kotlin", "kotlin", []), ".scala": ("Scala", "scala", []), ".exs": ("Elixir", "elixir", []), ".hs": ("Haskell", "runghc", []),
    ".zig": ("Zig", "zig", ["run"]), ".groovy": ("Groovy", "groovy", []), ".clj": ("Clojure", "clojure", []), ".ml": ("OCaml", "ocaml", []),
    ".fsx": ("F#", "dotnet", ["fsi"]), ".ps1": ("PowerShell", "pwsh", ["-NoProfile", "-File"]), ".tcl": ("Tcl", "tclsh", []),
    ".nim": ("Nim", "nim", ["r", "--hints:off"]), ".cr": ("Crystal", "crystal", ["run"]), ".v": ("V", "v", ["run"]), ".rkt": ("Racket", "racket", []), ".lua": ("Lua", "lua", []), ".swift": ("Swift", "swift", []),
}
SLOW = {".cs", ".fsx", ".kts", ".scala", ".zig", ".nim", ".go", ".cr"}
COMPILED = {".rs": ("Rust", ["rustc"]), ".cpp": ("C++", ["g++", "clang++"]), ".c": ("C", ["gcc", "clang"])}


def _env():
    return {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "PYTHONIOENCODING": "utf-8", "NO_COLOR": "1",
           "DOTNET_NOLOGO": "1", "DOTNET_CLI_TELEMETRY_OPTOUT": "1"}


def _exec(cmd, cwd, timeout):
    return subprocess.run(cmd, cwd=cwd, env=_env(), text=True, capture_output=True, timeout=timeout, encoding="utf-8",
                          errors="replace", stdin=subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


def direct_command(path):
    """The command that runs a file without a separate compile step, or None."""
    if path.suffix.lower() not in DIRECT:
        return None
    lang, prog, args = DIRECT[path.suffix.lower()]
    exe = find_bash() if prog == "bash" else shutil.which(prog)
    if not exe:
        raise ValueError(f"{lang} is not installed on this computer, so the file was not run")
    return [exe, *args, str(path)]


class App:
    """A long-running program, such as a server or a window, started for the user."""

    def __init__(self, path, cwd):
        cmd = direct_command(path)
        if not cmd:
            raise ValueError(f"I can't start {path.suffix or 'this kind of'} files")
        self.log = tempfile.TemporaryFile()
        self.proc = subprocess.Popen(cmd, cwd=cwd, env=_env(), stdin=subprocess.DEVNULL, stdout=self.log, stderr=self.log,
                                     creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                                     start_new_session=sys.platform != "win32")

    def wait(self, seconds):
        """Return the exit code, or None if it is still running after that long."""
        try:
            return self.proc.wait(seconds)
        except subprocess.TimeoutExpired:
            return None

    def output(self):
        self.log.seek(0)
        return self.log.read().decode("utf-8", "replace")

    def stop(self):
        """Stop this program and anything it started itself."""
        if self.proc.poll() is None:
            if sys.platform == "win32":
                subprocess.run(["taskkill", "/PID", str(self.proc.pid), "/T", "/F"], capture_output=True,
                               creationflags=subprocess.CREATE_NO_WINDOW)
            else:
                os.killpg(self.proc.pid, signal.SIGTERM)
            self.wait(5)


def run(path, cwd):
    """Return (exit code, output). Raises ValueError if the language cannot be run here."""
    ext = path.suffix.lower()
    if cmd := direct_command(path):
        r = _exec(cmd, cwd, 60 if ext in SLOW else 20)
        return r.returncode, r.stdout + r.stderr
    if ext in COMPILED:
        lang, compilers = COMPILED[ext]
        exe = next(filter(None, map(shutil.which, compilers)), None)
        if not exe:
            raise ValueError(f"{lang} is not installed on this computer, so the file was not run")
        with tempfile.TemporaryDirectory(prefix="vixrun_") as d:
            out = str(Path(d) / "program.exe")
            r = _exec([exe, str(path), "-o", out], cwd, 60)
            if r.returncode == 0:
                r = _exec([out], cwd, 20)
            return r.returncode, r.stdout + r.stderr
    if ext in (".html", ".htm", ".css"):
        raise ValueError("web pages open in a browser, so there is nothing to run")
    raise ValueError(f"I don't know how to run {ext or 'this kind of'} files")
