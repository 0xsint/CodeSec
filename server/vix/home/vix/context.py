"""Give Vix context: attached files, the parts of a project that match a question, and GitHub repos."""
import math
import os
import re
import shutil
import subprocess
from collections import Counter
from pathlib import Path

from .tools import SKIP_DIRS

SKIP = SKIP_DIRS | {"dist", "build", "target", "vendor", ".next", ".idea", ".vs", "bin", "obj"}
SECRET = re.compile(r"^(\.env.*|.*\.(pem|key|pfx|p12|kdbx)|id_(rsa|dsa|ecdsa|ed25519).*|credentials.*|secrets?\..*|\.npmrc|\.netrc|\.pypirc)$", re.I)
NOISE = re.compile(r"(\.min\.(js|css)|\.map|\.lock|-lock\.json|\.svg)$", re.I)
MAX_FILE = 200_000
ATTACH_CHARS, PROJECT_CHARS, CHUNK = 7000, 6500, 40
COMMON = set("the and for you can this that with what how does make please add fix file code from into not are was use "
             "should would could have has why when where all any get set new it in of to a is my me on do".split())


class ContextError(ValueError):
    pass


def read_text(path):
    """Return the text of a file, or None if it is too big, binary or probably secret."""
    path = Path(path)
    try:
        if SECRET.match(path.name) or path.stat().st_size > MAX_FILE:
            return None
        data = path.read_bytes()
    except OSError:
        return None
    if b"\0" in data[:4096]:
        return None
    return data.decode("utf-8", "replace").replace("\r\n", "\n")


def project_files(root, limit=3000):
    out = []
    for d, dirs, names in os.walk(root):  # does not follow links to other folders
        dirs[:] = sorted(x for x in dirs if x not in SKIP)
        for n in sorted(names):
            p = Path(d) / n
            if not SECRET.match(n) and not p.is_symlink():
                out.append(p)
                if len(out) >= limit:
                    return out
    return out


def words(text):
    """Lowercase words, also splitting camelCase and snake_case names."""
    found = re.findall(r"[A-Za-z][a-z]+|[A-Z]{2,}|[a-z]{2,}", text) + re.findall(r"\w{3,}", text)
    return [w.lower() for w in found if len(w) > 2 and w.lower() not in COMMON]


def attached(paths):
    """Text for files the user attached. Raises ContextError for unreadable files."""
    parts, left = [], ATTACH_CHARS
    for p in map(Path, paths):
        body = read_text(p)
        if body is None:
            raise ContextError(f"I can't use {p.name}: it's too big, not text, or looks like it holds secrets.")
        if left <= 0:
            parts.append(f"(no room left for {p.name})")
            continue
        cut = body[:left]
        left -= len(cut)
        parts.append(f"File {p.name}:\n```\n{cut.rstrip()}\n```" + ("\n(the rest of this file did not fit)" if len(cut) < len(body) else ""))
    return "\n\n".join(parts)


def project(root, question):
    """A file list plus the excerpts that best match the question, within a fixed size."""
    root = Path(root)
    files = project_files(root)
    if not files:
        return ""
    names = [p.relative_to(root).as_posix() for p in files]
    listing = "\n".join(names[:70]) + (f"\n(and {len(names) - 70} more)" if len(names) > 70 else "")
    parts = [f"Project {root.name} has these files:\n{listing[:2200]}"]
    chunks, seen = [], Counter()
    for p, name in zip(files[:1500], names):
        body = None if NOISE.search(name) else read_text(p)
        if not body:
            continue
        lines = body.splitlines()
        for i in range(0, len(lines), CHUNK):
            bag = Counter(words("\n".join(lines[i:i + CHUNK])))
            seen.update(bag.keys())
            chunks.append((name, i, lines[i:i + CHUNK], bag))
    ask, low = set(words(question)), question.lower()

    def score(c):
        name, i, _, bag = c
        s = sum(math.log(1 + len(chunks) / seen[w]) * min(bag[w], 3) ** 0.5 for w in ask if w in bag)
        s += 2.5 * len(ask & set(words(name)))
        if Path(name).name.lower() in low:
            s += 30 - i / CHUNK
        if name.lower().startswith("readme") and i == 0:
            s += 1.5  # a useful introduction when nothing else matches
        return s
    left = PROJECT_CHARS - len(parts[0])
    for c in sorted(chunks, key=score, reverse=True)[:6]:
        body = "\n".join(c[2])
        if score(c) <= 0 or left < 300:
            break
        body = body[:left]
        left -= len(body)
        parts.append(f"From {c[0]}, starting at line {c[1] + 1}:\n```\n{body}\n```")
    return "\n\n".join(parts)


def parse_github(link):
    """Return (owner, repo, branch or None) from a GitHub link or 'owner/repo'."""
    m = re.fullmatch(r"(?:(?:https?://)?(?:www\.)?github\.com/|git@github\.com:)?([A-Za-z0-9][A-Za-z0-9-]*)/([\w.-]+?)(?:\.git)?"
                     r"(?:/tree/([\w./-]+?))?/?(?:[?#].*)?", link.strip())
    if not m or m[2] in (".", "..") or (m[3] or "").startswith("-"):
        raise ContextError("That doesn't look like a GitHub link. Try something like github.com/owner/repo.")
    return m[1], m[2], m[3]


def clone(link, folder):
    """Download a repo into folder and return its path. An existing copy is reused, never overwritten."""
    owner, repo, branch = parse_github(link)
    dest = Path(folder) / f"{owner}-{repo}{'-' + re.sub(r'[^A-Za-z0-9_.-]', '-', branch) if branch else ''}"
    if dest.exists():
        return dest, False
    if not shutil.which("git"):
        raise ContextError("I need Git for this, and it isn't installed.")
    Path(folder).mkdir(parents=True, exist_ok=True)
    cmd = ["git", "-c", "core.symlinks=false", "clone", "--depth", "1", "--single-branch", "--no-tags"]
    cmd += (["--branch", branch] if branch else []) + ["--", f"https://github.com/{owner}/{repo}.git", str(dest)]
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GCM_INTERACTIVE": "never"}
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300, env=env,
                           stdin=subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except subprocess.TimeoutExpired:
        raise ContextError("That repo took more than five minutes to download, so I stopped. "
                           f"Part of it may be left in {dest}.") from None
    if r.returncode:
        text = r.stderr.lower()
        if "not found" in text or "could not read username" in text or "authentication" in text:
            raise ContextError("I couldn't open that repo. It may be misspelled, or private.")
        if "remote branch" in text:
            raise ContextError(f"That repo has no branch called {branch}.")
        raise ContextError("The download failed. Is the internet connection working?")
    return dest, True
