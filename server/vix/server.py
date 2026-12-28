"""Runs Vix, from the Vixcode project, without her window. Reads JSON commands on stdin and
writes JSON events on stdout, one per line. Usage: python server.py <Vixcode folder>

Her own engine does the work, so her rules and her questions before an action are the same here.
A job with a "root" lets her use her tools in that folder; without one she can only talk, which
is all that people joining over a shared link get."""

import json
import os
import queue
import sys
import threading

import large

# Keep stdout for protocol messages only; stray library prints go to stderr.
_out, sys.stdout = sys.stdout, sys.stderr

# Move the command pipe off fd 0. On Windows, importing torch while another thread
# is blocked reading stdin deadlocks.
_in = os.fdopen(os.dup(0), encoding="utf-8")
_null = os.open(os.devnull, os.O_RDONLY)
os.dup2(_null, 0)
os.close(_null)

jobs: queue.Queue = queue.Queue()
lock = threading.Lock()
cancelled = set()
current = None  # the id of the job being answered
engine = None
sizes = None  # see large.py


def send(**event):
    _out.write(json.dumps(event) + "\n")
    _out.flush()


def tell(kind, **event):
    if current is not None:
        send(type=kind, id=current, **event)


def read_commands():
    for line in _in:
        command = json.loads(line)
        kind = command["type"]
        if kind in ("ask", "forget"):
            jobs.put(command)
        elif kind == "stop":
            with lock:
                cancelled.add(command["id"])
                if current == command["id"]:
                    engine.stop()
        elif kind == "answer" and command["id"] == current:
            engine.answer(bool(command["allowed"]))
    # The app closed the pipe: leave nothing running that she started.
    if engine is not None:
        engine.stop()
        engine.workspace.stop_app()
    os._exit(0)


last_state = None


def tell_state(state):
    """The engine repeats "working" with every word it writes."""
    global last_state
    if (current, state) != last_state:
        last_state = (current, state)
        tell("state", state=state)


def make_engine(home):
    global engine, sizes
    from PySide6.QtCore import Qt
    from vix import context, engine as engine_module, tools

    sizes = large.install(engine_module, context, tools, tell)
    made = engine_module.Engine(sizes["Workspace"](home))
    direct = Qt.ConnectionType.DirectConnection  # there is no Qt event loop here
    made.status.connect(tell_state, direct)
    made.reply_started.connect(lambda: tell("reply"), direct)
    made.reply_text.connect(lambda words: tell("text", text=words), direct)
    made.tool_started.connect(lambda call, needs: tell("tool", name=call["name"], input=call["input"], needs=needs), direct)
    made.tool_finished.connect(lambda out, err: tell("result", text=out, error=err), direct)
    made.note.connect(lambda words: tell("note", text=words), direct)
    made.failed.connect(lambda words: tell("note", text=words), direct)
    engine = made


def talk(job):
    """Answer without any tools: whatever the model writes, nothing is opened, changed or run."""
    from vix import context, guard
    from vix.engine import CHAT
    from vix.format import text

    only_talk = (guard.PLAIN_SYSTEM_PERSONA + " You know many programming languages. Here you can only chat: you cannot open, "
                 "change or run files, so put any code in your reply and never claim that you ran it.")
    engine.messages.append({"role": "user", "content": [text(job["text"])]})
    engine.extra = ""
    if job.get("file"):
        engine.extra, note = large.describe(job["file"]["name"], job["file"]["text"], job["text"], sizes["room"], context.words)
        if note:
            tell("note", text=note)
    engine.chatting = False
    tell("state", state="thinking")
    tell("reply")
    if guard.sexual(job["text"]):
        words = guard.NO_SEXUAL_PLAIN
    else:
        engine._set_strength(CHAT)
        raw = engine._generate_with(only_talk)
        words = engine._voice(raw.split("<tool")[0].strip()) or "I can only talk here, not open or run files. Could you paste the code you mean?"
        if guard.sexual(words):
            words = guard.NO_SEXUAL_PLAIN
    engine.messages.append({"role": "assistant", "content": [text(words)]})
    tell("text", text=words)


def work(job):
    """Her usual turn: she may read the project, and asks before she changes or runs anything."""
    from pathlib import Path
    from vix import context

    sizes["question"] = job["text"]
    root = Path(job["root"]).resolve()
    if engine.workspace.root != root:
        engine.workspace.stop_app()
        engine.workspace = sizes["Workspace"](root)
    files = []
    if job.get("path"):
        if context.read_text(job["path"]) is None:
            tell("note", text=f"{Path(job['path']).name} was left out: it is over 2 MB, not text, or looks like it holds secrets.")
        else:
            files = [job["path"]]
    engine.use_project = bool(job.get("project"))
    engine._turn(job["text"], files)


def main():
    global current
    home = os.path.abspath(sys.argv[1])
    sys.path.insert(0, home)
    threading.Thread(target=read_commands, daemon=True).start()
    talks = {}  # session -> its conversation
    loaded = False
    while True:
        job = jobs.get()
        if job["type"] == "forget":
            talks.pop(job["session"], None)
            continue
        with lock:
            current = job["id"]
        problem = None
        try:
            if not loaded:
                tell("state", state="loading")
                if engine is None:
                    make_engine(home)
                where = engine._load()
                sizes["fit"](engine.model.device.type == "cuda")
                tell("loaded", where=where)
                loaded = True
            with lock:
                skip = job["id"] in cancelled
                if not skip:
                    engine._stop.clear()
            if not skip:
                engine.messages = talks.setdefault(job["session"], [])
                keep = len(engine.messages)
                engine.plain_chat = False
                try:
                    (work if job.get("root") else talk)(job)
                except Exception:
                    del engine.messages[keep:]  # leave the history in a valid state
                    raise
        except Exception as e:  # noqa: BLE001 - reported to the user
            problem = str(e) or type(e).__name__
        with lock:
            cancelled.discard(job["id"])
            current = None
        if not loaded and problem:  # another try needs a fresh process
            send(type="error", id=job["id"], message=problem, fatal=True)
        elif problem:
            send(type="error", id=job["id"], message=problem)
        else:
            running = sum(a.wait(0) is None for a in engine.workspace.apps)
            send(type="done", id=job["id"], apps=running)


if __name__ == "__main__":
    main()
