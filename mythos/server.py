"""Chat backend. Reads JSON commands on stdin, writes JSON events on stdout."""

import json
import os
import queue
import sys
import threading
import time
import traceback

# Keep stdout for protocol messages only; stray library prints go to stderr.
_out, sys.stdout = sys.stdout, sys.stderr

# Move the command pipe off fd 0. On Windows, importing torch while another thread
# is blocked reading stdin deadlocks.
_in = os.fdopen(os.dup(0), encoding="utf-8")
_null = os.open(os.devnull, os.O_RDONLY)
os.dup2(_null, 0)
os.close(_null)

MAX_CONTEXT = 4048  # prompt + reply, in tokens; bounds memory use and latency

commands: queue.Queue = queue.Queue()
stop = threading.Event()


def send(**event):
    _out.write(json.dumps(event) + "\n")
    _out.flush()


def read_commands():
    for line in _in:
        command = json.loads(line)
        if command["type"] == "stop":
            stop.set()
        else:
            if command["type"] == "chat":
                stop.clear()
            commands.put(command)
    os._exit(0)  # the app closed the pipe; don't linger mid-download or mid-reply


def build_prompt(tokenizer, system, messages, budget):
    """Tokenize the chat, dropping the oldest turns until it fits the budget."""
    messages = list(messages)
    head = [{"role": "system", "content": system}] if system.strip() else []
    while True:
        text = tokenizer.apply_chat_template(
            head + messages, tokenize=False, add_generation_prompt=True
        )
        ids = tokenizer.encode(text, add_special_tokens=False)
        if len(ids) <= budget:
            return ids
        if len(messages) <= 1:
            raise ValueError("That message is too long. Shorten it and send it again.")
        messages = messages[1:]
        while len(messages) > 1 and messages[0]["role"] != "user":
            messages = messages[1:]


def main():
    threading.Thread(target=read_commands, daemon=True).start()

    import torch
    import mythos_model

    device = "cuda" if torch.cuda.is_available() else "cpu"
    model = tokenizer = None

    while True:
        command = commands.get()
        try:
            if command["type"] == "load":
                model = tokenizer = None  # free the old model before loading the next
                send(type="status", state="downloading")
                path = mythos_model.fetch(command["model"])
                send(type="status", state="loading")
                model, tokenizer = mythos_model.load(path, device)
                send(type="ready", model=command["model"], device=device)

            elif command["type"] == "chat":
                if model is None:
                    raise ValueError("No model is loaded. Pick one in the sidebar.")
                limit = max(1, min(int(command["maxTokens"]), MAX_CONTEXT // 2))
                prompt = build_prompt(
                    tokenizer, command["system"], command["messages"], MAX_CONTEXT - limit
                )
                started, ids, sent = time.time(), [], ""
                for token in mythos_model.stream(
                    model, prompt, limit, float(command["temperature"]),
                    set(tokenizer.all_special_ids), stop.is_set,
                ):
                    ids.append(token)
                    text = tokenizer.decode(ids)
                    if not text.endswith("\ufffd"):  # wait for whole characters
                        send(type="token", text=text[len(sent):])
                        sent = text
                send(type="done", tokens=len(ids), seconds=time.time() - started,
                     truncated=len(ids) == limit)
        except Exception as error:
            traceback.print_exc()
            send(type="error", during=command["type"], message=str(error))


if __name__ == "__main__":
    main()
