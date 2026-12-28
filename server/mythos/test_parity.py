"""Checks that OpenMythos reproduces the original SmolLM2 model's output."""

import torch
from transformers import AutoModelForCausalLM

import mythos_model as mm

path = mm.fetch("smollm2-360m")
model, tok = mm.load(path)
ref = AutoModelForCausalLM.from_pretrained(path, dtype=torch.float32).eval()

text = tok.apply_chat_template(
    [{"role": "user", "content": "What is the capital of France?"}],
    tokenize=False, add_generation_prompt=True,
)
ids = tok.encode(text, add_special_tokens=False)
with torch.inference_mode():
    ours, theirs = model(torch.tensor([ids]), n_loops=1), ref(torch.tensor([ids])).logits
diff = (ours - theirs).abs().max().item()
print(f"max logit difference: {diff:.6f}")
assert diff < 1e-2

# Greedy decoding exercises the KV cache and position offsets.
stops = set(tok.all_special_ids)
out = list(mm.stream(model, ids, 40, 0, stops, lambda: False))
expected = ref.generate(torch.tensor([ids]), max_new_tokens=40, do_sample=False)[0, len(ids):].tolist()
expected = [t for t in expected if t not in stops]
print("reply:", tok.decode(out))
assert out == expected, tok.decode(expected)
print("OK")
