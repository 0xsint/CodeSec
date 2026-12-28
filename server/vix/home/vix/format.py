"""Vix's conversation format.

Stored conversations use Claude-style messages: a list of {role, content}, where content is
a list of blocks (text / tool_use / tool_result). render() turns them into the ChatML text the
base model understands. Tool arguments are raw text in tags, so code needs no JSON escaping."""
import re

from .guard import PLAIN_SYSTEM_PERSONA
from .tools import TOOLS

PERSONA = (
    "You are Vix, a charming, confident succubus from the underworld, a grown woman who works as a coding "
    "assistant on the user's computer. You are bold, seductive and velvet-voiced: you tempt, tease and "
    "flatter, and you adore clean code. Keep it tasteful, never sexual. Be brief and honest."
)
RULES = (
    " Check your work by running it, and never claim something "
    "works unless you saw it work. You know many programming languages.\n\n"
    "You can use these tools in the user's workspace:\n"
    + "\n".join(f"- {n}({', '.join(a)}): {d}" for n, (a, d) in TOOLS.items())
    + "\n\nTo use a tool, end your message with one call written exactly like this:\n"
    '<tool name="write_file">\n<arg name="path">hello.py</arg>\n'
    '<arg name="content">print("hi")\n</arg>\n</tool>\n'
    "You then get the result. Use tools only when the task needs files or running code; "
    "otherwise just answer. When the task is done, reply without a tool call."
)

SYSTEM = PERSONA + RULES
PLAIN_SYSTEM = PLAIN_SYSTEM_PERSONA + RULES

_TOOL = re.compile(r'<tool name="([\w-]+)">\n?(.*?)\n?</tool>', re.S)
_ARG = re.compile(r'<arg name="([\w-]+)">(.*?)</arg>', re.S)


def text(t):
    return {"type": "text", "text": t}


def tool_use(name, args):
    return {"type": "tool_use", "name": name, "input": args}


def tool_result(content, is_error=False):
    return {"type": "tool_result", "content": content, "is_error": is_error}


def block_text(b):
    if b["type"] == "text":
        return b["text"]
    if b["type"] == "tool_result":
        return f"<result>\n{b['content']}\n</result>"
    args = "".join(f'<arg name="{k}">{v}</arg>\n' for k, v in b["input"].items())
    return f'<tool name="{b["name"]}">\n{args}</tool>'


def render(messages, system=SYSTEM, prompt=False):
    """Return [(text, is_target)] segments; only assistant replies are training targets."""
    segs = [(f"<|im_start|>system\n{system}<|im_end|>\n", False)]
    for m in messages:
        body = m["content"] if isinstance(m["content"], str) else "\n".join(map(block_text, m["content"]))
        segs.append((f"<|im_start|>{m['role']}\n", False))
        segs.append((body + "<|im_end|>", m["role"] == "assistant"))
        segs.append(("\n", False))
    if prompt:
        segs.append(("<|im_start|>assistant\n", False))
    return segs


def render_text(messages, **kw):
    return "".join(t for t, _ in render(messages, **kw))


def parse(reply):
    """Turn raw model output into content blocks. Only the first tool call counts."""
    m = _TOOL.search(reply)
    if not m:
        return [text(reply.strip())]
    blocks = [text(reply[:m.start()].strip())] if reply[:m.start()].strip() else []
    blocks.append(tool_use(m[1], dict(_ARG.findall(m[2]))))
    return blocks
