"""Lets Vix work with files up to 2 MB. Her model can hold only a small part of such a file at once, so
the whole file is searched here and she gets the parts that fit the question, with their line numbers."""

import math
import re
from collections import Counter
from pathlib import Path

MAX_FILE = 2 * 1024 * 1024
ROOM_GPU, ROOM_CPU = 11000, 7000  # characters of a file she gets; more fills an 8 GB card, and she slows to a crawl
CONTEXT_GPU = 7000  # tokens, with the conversation
PROJECT_LARGE = 8 * 1024 * 1024  # how much of a project's large files is searched for one question
USUAL = 200_000  # files up to this size are always searched
LINES, CHARS = 40, 1600  # the size of one part

DEFINES = re.compile(r"^\s*(?:export\s+|default\s+|public\s+|private\s+|protected\s+|static\s+|async\s+|pub\s+|abstract\s+|final\s+)*"
                     r"(?:def|class|function|func|fn|interface|struct|enum|trait|impl|module|namespace|type|sub|CREATE\s+TABLE)\b[^\n]{0,90}|^#{1,4}\s[^\n]{1,90}", re.I)
AT_LINE = re.compile(r"\blines?\s+(\d{1,7})", re.I)


def split(body):
    """(first line, last line, text) of each part. A very long line is cut into several."""
    parts, held, size, first = [], [], 0, 1
    lines = body.split("\n")
    for n, line in enumerate(lines, 1):
        if held and (len(held) >= LINES or size + len(line) > CHARS):
            parts.append((first, n - 1, "\n".join(held)))
            held, size, first = [], 0, n
        while len(line) > CHARS:
            parts.append((n, n, line[:CHARS]))
            line = line[CHARS:]
        held.append(line)
        size += len(line) + 1
    parts.append((first, len(lines), "\n".join(held)))
    return parts


def pick(body, question, room, words):
    """The parts that fit the question best, in the order of the file."""
    parts = split(body)
    ask = set(words(question))
    bags = [Counter(w for w in words(text) if w in ask) for _, _, text in parts]
    seen = Counter(w for bag in bags for w in bag)
    asked_lines = [int(n) for n in AT_LINE.findall(question)]

    def score(i):
        first, last, text = parts[i]
        total = sum(math.log(1 + len(parts) / seen[w]) * min(n, 3) ** 0.5 for w, n in bags[i].items())
        for line in text.split("\n"):  # where something is defined matters more than where it is used
            if DEFINES.match(line):
                total += sum(2 * math.log(1 + len(parts) / seen[w]) for w in set(words(line)) & ask)
        return total + 1000 * any(first <= n <= last for n in asked_lines)

    scores = [score(i) for i in range(len(parts))]
    # Common words match nearly everywhere; parts with no more than those would only distract her.
    best = sorted((i for i in range(len(parts)) if scores[i] > max(scores) * 0.3), key=lambda i: -scores[i])
    # What comes right after a good part often belongs to it, and what a file starts with explains it.
    near = [j for i in best[:2] for j in (i, i + 1) if j < len(parts)]
    order = list(dict.fromkeys([*near, 0, *best] if best else [0, len(parts) - 1, *range(1, len(parts))]))
    chosen, left = [], room
    for i in order:
        if len(parts[i][2]) + 40 > left:
            break
        left -= len(parts[i][2]) + 40
        chosen.append(i)
    return [parts[i] for i in sorted(chosen)]


def outline(body, question, room, words):
    """Lines that define something, those that fit the question first."""
    ask = set(words(question))
    found = [(n, line.strip()[:100]) for n, line in enumerate(body.split("\n"), 1) if DEFINES.match(line[:300])]
    found.sort(key=lambda f: -len(ask & set(words(f[1]))))
    chosen = []
    for n, line in found:
        room -= len(line) + 9
        if room < 0:
            break
        chosen.append((n, line))
    return "\n".join(f"{n}: {line}" for n, line in sorted(chosen))


def spans(parts):
    """'1-40, 380-460' for the parts' lines."""
    out = []
    for first, last, _ in parts:
        if out and first <= out[-1][1] + 1:
            out[-1][1] = max(last, out[-1][1])
        else:
            out.append([first, last])
    return ", ".join(f"{a}-{b}" if a != b else str(a) for a, b in out)


def describe(name, body, question, room, words):
    """What she is given of a file, and a note for the user if that is not all of it (else None)."""
    if len(body) <= room:
        return f"File {name}:\n```\n{body.rstrip()}\n```", None
    count = body.count("\n") + 1
    listing = outline(body, question, room // 8, words)
    parts = pick(body, question, room - len(listing) - 300, words)
    pieces = [f"File {name} has {count} lines, too many to show. These are the parts that fit the request best; the rest is left out."]
    if listing:
        pieces.append(f"Some of what it defines, by line:\n{listing}")
    pieces += [f"{name}, lines {a} to {b}:\n```\n{text.rstrip()}\n```" for a, b, text in parts]
    return "\n\n".join(pieces), f"{name} is long ({count} lines), so Vix searched it and read the parts that fit your question: lines {spans(parts)}."


def install(engine_module, context, tools, tell):
    """Puts this into her engine, whichever copy of it runs. Returns the settings that change with each question."""
    state = {"question": "", "room": ROOM_CPU, "large": None}
    context.MAX_FILE = MAX_FILE
    read, project = context.read_text, context.project

    def read_text(path):
        if state["large"] is not None:  # searching a project
            try:
                size = Path(path).stat().st_size
            except OSError:
                return None
            if size > USUAL:
                if size > state["large"]:
                    return None
                state["large"] -= size
        return read(path)

    def attached(paths):
        out = []
        for p in map(Path, paths):
            body = read_text(p)
            if body is None:
                raise context.ContextError(f"I can't use {p.name}: it's over 2 MB, not text, or looks like it holds secrets.")
            words, note = describe(p.name, body, state["question"], state["room"] // len(paths), context.words)
            if note:
                tell("note", text=note)
            out.append(words)
        return "\n\n".join(out)

    def search(root, question):
        state["large"] = PROJECT_LARGE
        try:
            return project(root, question)
        finally:
            state["large"] = None

    context.read_text, context.attached, context.project = read_text, attached, search

    class Workspace(tools.Workspace):
        def write_file(self, path, content):
            p = self._path(path)
            if p.is_file() and len(content) < p.stat().st_size / 2 and p.stat().st_size > state["room"]:
                return "Error: this file is long and you have not seen all of it, so writing it would lose the rest. Use edit_file", True
            return super().write_file(path, content)

    state["Workspace"] = Workspace
    state["fit"] = lambda gpu: (state.update(room=ROOM_GPU if gpu else ROOM_CPU), setattr(engine_module, "MAX_CONTEXT", CONTEXT_GPU if gpu else engine_module.MAX_CONTEXT))
    return state
