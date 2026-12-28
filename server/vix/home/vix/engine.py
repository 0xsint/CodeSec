"""Background worker: owns the model and runs the agent loop for the app."""
import queue
import re
from pathlib import Path
import threading

from PySide6.QtCore import QThread, Signal

from . import context, guard, voice
from .format import PLAIN_SYSTEM, SYSTEM, parse, render_text, text, tool_result
from .tools import EDITS, NEEDS_APPROVAL

MAX_TURNS = 12
# Measured: at full strength she failed simple requests that she gets right at 80%. 60% is best for coding questions in chat.
WORK, CHAT, FLIRT = 0.8, 0.6, 1.0
_WORK = re.compile(r"\b[\w-]+\.(?:py|js|ts|java|cs|rs|go|cpp|c|h|rb|php|sh|html?|css|json|lua|kt|swift|txt|md|png|wav)\b|\b(?:files?|folder|workspace|project|repo|"
                   r"run|tests?|fix|bug|failing|broken|save|server|app|web\s*page|page|website|sprite|icon|background|picture|draw|sound|sfx|edit|create|build)\b", re.I)
_CHAT = re.compile(r"\b(?:in\s+(?:the\s+)?chat|no\s+files|just\s+(?:show|tell|explain)|what\s+(?:is|are|does)|how\s+(?:do|does|can|to)|why|explain|difference)\b", re.I)


_CODING = re.compile(r"`|\b(?:python|java\w*|typescript|rust|css|html|sql|c\+\+|c#|php|swift|kotlin|bash|shell|regex|api|code\s+(?:for|that|to)|functions?|class(?:es)?|loops?|"
                     r"lists?|dicts?|tuples?|strings?|arrays?|algorithm|syntax|variables?|recursion|write|implement|return)\b|\bwhat\s+(?:is|are|does)\s+(?:an?\s|the\s)|\bhow\s+(?:do|to|can)\b", re.I)


def strength_for(prompt, has_context, persona=False):
    if has_context and not re.search(r"\bin\s+chat\b", prompt, re.I):
        return WORK
    if _WORK.search(prompt) and not _CHAT.search(prompt):
        return WORK
    if persona and small_talk(prompt):
        return FLIRT  # her personality comes from the training
    return CHAT


def small_talk(prompt):
    return len(prompt) < 200 and not _CODING.search(prompt) and (not _WORK.search(prompt) or bool(_CHAT.search(prompt)))


MAX_CONTEXT = 6000


def fit_context(messages, count):
    """Drop whole old exchanges until the conversation fits; never split a tool exchange."""
    msgs = list(messages)
    while count(msgs) > MAX_CONTEXT:
        starts = [i for i, m in enumerate(msgs) if i and m["role"] == "user" and m["content"][0]["type"] == "text"]
        if not starts:
            break
        msgs = msgs[starts[0]:]
    return msgs


def with_context(messages, extra):
    """Put project context in front of the newest question only, so old copies don't fill the memory."""
    out = list(messages)
    for i in range(len(out) - 1, -1, -1):
        block = out[i]["content"][0]
        if out[i]["role"] == "user" and block["type"] == "text":
            if extra:
                out[i] = {**out[i], "content": [text(f"{extra}\n\nThe text above is already open, so answer from it when you can.\n\nMy request: {block['text']}")]}
            break
    return out


class Engine(QThread):
    minor = Signal()                # the user said they are under 18
    note = Signal(str)              # something the app itself wants to point out
    cloned = Signal(str, bool)      # folder, newly downloaded
    clone_failed = Signal(str)
    status = Signal(str)            # loading / ready / thinking / working / error
    loaded = Signal(str)            # description of the device, or "" on failure
    failed = Signal(str)
    reply_started = Signal()
    reply_text = Signal(str)        # visible text so far
    tool_started = Signal(dict, bool)   # call, needs approval
    tool_finished = Signal(str, bool)
    turn_done = Signal()

    def __init__(self, workspace):
        super().__init__()
        self.workspace = workspace
        self.messages = []
        self.auto_edits = False
        self.use_project = False
        self.flirty = False         # only the user can turn this on, after confirming they are an adult
        self.is_minor = False
        self.plain_chat = False
        self.chatting = False
        self.extra = ""
        self._inbox = queue.Queue()
        self._stop = threading.Event()
        self._answer = queue.Queue()

    # called from the UI thread
    def ask(self, prompt, files=()):
        self._stop.clear()
        self._inbox.put((prompt, list(files)))

    def clone(self, link, folder):
        def work():
            try:
                dest, new = context.clone(link, folder)
                self.cloned.emit(str(dest), new)
            except (context.ContextError, OSError) as e:
                self.clone_failed.emit(str(e))
        threading.Thread(target=work, daemon=True).start()

    def answer(self, allowed):
        self._answer.put(allowed)

    def stop(self):
        self._stop.set()
        self._answer.put(False)

    def shutdown(self):
        self.stop()
        self._inbox.put(None)

    # worker thread
    def run(self):
        self.status.emit("loading")
        try:
            where = self._load()
        except Exception as e:
            self.failed.emit(f"I couldn't load my model: {e}")
            self.status.emit("error")
            self.loaded.emit("")
            return
        self.loaded.emit(where)
        self.status.emit("ready")
        while (job := self._inbox.get()) is not None:
            keep = len(self.messages)
            try:
                self._turn(*job)
            except Exception as e:
                del self.messages[keep:]  # leave the history in a valid state
                self.failed.emit(f"Something went wrong: {e}")
            self.status.emit("ready")
            self.turn_done.emit()

    def _load(self):
        import torch
        from . import model
        if not (model.ADAPTER / "adapter_config.json").exists():
            raise FileNotFoundError("model/vix-lora is missing. Run train.py first.")
        try:
            self.model, self.tok = model.load(merge=False)
        except torch.OutOfMemoryError:
            torch.cuda.empty_cache()
            self.model, self.tok = model.load(device="cpu", merge=False)
        return "on your GPU" if self.model.device.type == "cuda" else "on your CPU (slower)"

    @property
    def persona_on(self):
        return self.flirty and not self.is_minor and not self.plain_chat

    def _set_strength(self, strength):
        from .model import set_strength
        set_strength(self.model, strength)

    def _voice(self, words):
        """In plain mode, remove any flirty words that slip through (never inside code)."""
        return words if self.persona_on else guard.plain_words(words)

    def _generate(self):
        return self._generate_with(SYSTEM if self.persona_on else PLAIN_SYSTEM)

    def _generate_with(self, system):
        from transformers import TextIteratorStreamer
        from .model import generate
        count = lambda m: len(self.tok(render_text(m, prompt=True, system=system))["input_ids"])  # noqa: E731
        msgs = fit_context(with_context(self.messages, self.extra), count)
        chatting = self.chatting and self.persona_on
        prompt = render_text(voice.messages() + msgs if chatting else msgs, prompt=True, system=system)
        streamer = TextIteratorStreamer(self.tok, skip_prompt=True, skip_special_tokens=True)
        box = {}

        def work():
            try:
                box["out"] = generate(self.model, self.tok, [prompt], streamer=streamer, should_stop=self._stop.is_set,
                                      temperature=0.6 if chatting else None, max_new_tokens=200 if chatting else 900)[0]
            except Exception as e:
                box["error"] = e
                streamer.end()
        t = threading.Thread(target=work)
        t.start()
        so_far = ""
        for piece in streamer:
            so_far += piece
            self.reply_text.emit(self._voice(so_far.split("<tool")[0].rstrip()))
            if "<tool" in so_far:
                self.status.emit("working")
        t.join()
        if "error" in box:
            raise box["error"]
        return box["out"]

    def _screen(self, prompt):
        """Apply the fixed rules. Returns a ready answer if the model should not see this message."""
        if guard.says_minor(prompt) and not self.is_minor:
            self.is_minor = True
            self.messages.clear()  # earlier flirty replies must not colour the rest
            self.minor.emit()
        if guard.wants_plain(prompt):
            self.plain_chat = True
        if guard.sexual(prompt):
            return guard.NO_SEXUAL if self.persona_on else guard.NO_SEXUAL_PLAIN
        return None

    def _say(self, words):
        self.messages.append({"role": "assistant", "content": [text(words)]})
        self.reply_started.emit()
        self.reply_text.emit(words)

    def _turn(self, prompt, files):
        fixed = self._screen(prompt)
        if fixed:
            self.messages.append({"role": "user", "content": [text(prompt)]})
            self._say(fixed)
            return
        last_run, seen = None, {}
        parts = [context.attached(files)] if files else []
        if self.use_project:
            parts.append(context.project(Path(self.workspace.root), prompt))
        self.extra = "\n\n".join(p for p in parts if p)
        strength = strength_for(prompt, bool(self.extra), self.persona_on)
        self.chatting = not self.extra and small_talk(prompt)
        self.messages.append({"role": "user", "content": [text(prompt)]})
        for _ in range(MAX_TURNS):
            self.status.emit("thinking")
            self.reply_started.emit()
            self._set_strength(strength)
            raw = self._generate()
            if self._stop.is_set():
                self.messages.append({"role": "assistant", "content": [text(raw.split("<tool")[0].strip() or "(stopped)")]})
                return
            blocks = parse(raw)
            if blocks[0]["type"] == "text":
                blocks[0]["text"] = self._voice(blocks[0]["text"])
            if blocks[0]["type"] == "text" and guard.sexual(blocks[0]["text"]):
                words = guard.NO_SEXUAL if self.persona_on else guard.NO_SEXUAL_PLAIN
                self.messages.append({"role": "assistant", "content": [text(words)]})
                self.reply_text.emit(words)
                return
            self.messages.append({"role": "assistant", "content": blocks})
            call = blocks[-1]
            if call["type"] != "tool_use":
                self.reply_text.emit(call["text"])
                if last_run is False and guard.claims_success(call["text"]):
                    self.note.emit("Heads up: the last program she ran ended with an error, so this isn't working yet, whatever she says.")
                return
            edits = call["name"] in EDITS
            needs = call["name"] in NEEDS_APPROVAL and not (edits and self.auto_edits)
            while not self._answer.empty():
                self._answer.get_nowait()
            self.chatting = False
            strength = WORK  # once she is using tools, stay at working strength
            self.tool_started.emit(call, needs)
            self.status.emit("asking" if needs else "working")
            allowed = self._answer.get() if needs else True
            if not allowed or self._stop.is_set():
                self.messages.append({"role": "user", "content": [tool_result("The user declined this action.", True)]})
                self.messages.append({"role": "assistant", "content": [text("Okay, I won't do that. What would you like instead?")]})
                self.tool_finished.emit("Declined", True)
                self.reply_started.emit()
                self.reply_text.emit("Okay, I won't do that. What would you like instead?")
                return
            self.status.emit("working")
            out, err = self.workspace.execute(call["name"], call["input"])
            self.messages.append({"role": "user", "content": [tool_result(out, err)]})
            self.tool_finished.emit(out, err)
            if call["name"] in ("run_file", "start_app"):
                last_run = not err
            step = (call["name"], str(call["input"]), out)
            seen[step] = seen.get(step, 0) + 1
            if seen[step] >= 3:
                self._say("I'm going round in circles on this one, so I've stopped. It isn't fixed yet. "
                          "Could you tell me what the code should do in the case that fails?")
                return
        self.failed.emit("I took a lot of steps without finishing, so I'm pausing here. Try a smaller request?")
