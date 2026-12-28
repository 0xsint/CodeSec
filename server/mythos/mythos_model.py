"""Runs SmolLM2-Instruct weights inside the open-mythos `OpenMythos` model.

open-mythos ships an architecture but no trained weights. SmolLM2 uses the same
building blocks (RMSNorm, RoPE, grouped-query attention, SwiGLU), so its layers
load exactly into the prelude and coda. The recurrent block has no counterpart
in SmolLM2, so it is set to pass its input through unchanged.
"""

from pathlib import Path

import torch
from huggingface_hub import snapshot_download
from open_mythos import Expert, MythosConfig, OpenMythos, precompute_rope_freqs, mythos_3b
from safetensors.torch import load_file
from transformers import AutoConfig, AutoTokenizer

MODELS = {
    "smollm2-360m": "HuggingFaceTB/SmolLM2-360M-Instruct",
    "smollm2-1.7b": "HuggingFaceTB/SmolLM2-1.7B-Instruct",
}


def fetch(model_key: str) -> Path:
    """Return the local weights folder, downloading only if it isn't cached."""
    args = dict(
        repo_id=MODELS[model_key],
        allow_patterns=["*.json", "*.safetensors", "*.txt"],
        ignore_patterns=["runs/*", "onnx/*"],
    )
    try:
        path = Path(snapshot_download(**args, local_files_only=True))
        if any(path.glob("*.safetensors")) and (path / "tokenizer.json").exists():
            return path
    except Exception:
        pass  # not cached yet
    return Path(snapshot_download(**args))


def _to_interleaved_rope(w: torch.Tensor, heads: int) -> torch.Tensor:
    """HF stores rotary pairs split in halves; open-mythos expects them adjacent."""
    rows, cols = w.shape
    return w.view(heads, 2, rows // heads // 2, cols).transpose(1, 2).reshape(rows, cols)


def load(path: Path, device: str = "cpu"):
    hf = AutoConfig.from_pretrained(path)
    rope = getattr(hf, "rope_parameters", None) or {}
    cfg = MythosConfig(
        vocab_size=hf.vocab_size,
        dim=hf.hidden_size,
        n_heads=hf.num_attention_heads,
        n_kv_heads=hf.num_key_value_heads,
        max_seq_len=hf.max_position_embeddings,
        rope_theta=rope.get("rope_theta") or hf.rope_theta,
        attn_type="gqa",
        prelude_layers=hf.num_hidden_layers // 2,
        coda_layers=hf.num_hidden_layers - hf.num_hidden_layers // 2,
        # The recurrent block is a pass-through, so keep it as small as possible.
        max_loop_iters=1,
        n_experts=1,
        n_shared_experts=1,
        n_experts_per_tok=1,
        expert_dim=8,
        lora_rank=1,
    )

    # Build without allocating memory; load_state_dict(assign=True) fills it in.
    with torch.device("meta"):
        model = OpenMythos(mythos_3b)
        for block in [*model.prelude, *model.coda]:
            block.ffn = Expert(cfg.dim, hf.intermediate_size)
    for module in model.modules():
        if type(module).__name__ == "RMSNorm":
            module.eps = hf.rms_norm_eps

    dtype = torch.float32 if device == "cpu" else torch.bfloat16
    src = {}
    for file in sorted(path.glob("*.safetensors")):
        src.update(load_file(file))
    src = {k: v.to(dtype) for k, v in src.items()}

    state = {
        # Everything in the recurrent block starts at zero ...
        k: torch.zeros(v.shape, dtype=dtype)
        for k, v in model.state_dict().items()
        if k.startswith("recurrent.")
    }
    # ... then: h = A*h + B*e + block(0) with A = 0, B = 1, block(0) = 0,
    # and a halting probability of 1, so the output is exactly the input.
    state["recurrent.injection.log_dt"].fill_(20.0)
    state["recurrent.injection.B"].fill_(1.0)
    state["recurrent.act.halt.bias"].fill_(100.0)

    state["embed.weight"] = state["head.weight"] = src["model.embed_tokens.weight"]
    state["norm.weight"] = src["model.norm.weight"]
    state["freqs_cis"] = precompute_rope_freqs(
        cfg.dim // cfg.n_heads, cfg.max_seq_len, cfg.rope_theta
    )
    state["freqs_cis_mla"] = precompute_rope_freqs(
        cfg.qk_rope_head_dim, cfg.max_seq_len, cfg.rope_theta
    )
    for i in range(hf.num_hidden_layers):
        a = f"model.layers.{i}."
        b = (
            f"prelude.{i}."
            if i < cfg.prelude_layers
            else f"coda.{i - cfg.prelude_layers}."
        )
        state[b + "attn_norm.weight"] = src[a + "input_layernorm.weight"]
        state[b + "ffn_norm.weight"] = src[a + "post_attention_layernorm.weight"]
        state[b + "attn.wq.weight"] = _to_interleaved_rope(
            src[a + "self_attn.q_proj.weight"], cfg.n_heads
        )
        state[b + "attn.wk.weight"] = _to_interleaved_rope(
            src[a + "self_attn.k_proj.weight"], cfg.n_kv_heads
        )
        state[b + "attn.wv.weight"] = src[a + "self_attn.v_proj.weight"]
        state[b + "attn.wo.weight"] = src[a + "self_attn.o_proj.weight"]
        for name in ("gate", "up", "down"):
            state[f"{b}ffn.{name}.weight"] = src[f"{a}mlp.{name}_proj.weight"]

    model.load_state_dict(state, strict=True, assign=True)
    return model.to(device).eval(), AutoTokenizer.from_pretrained(path)


def _sample(logits, seen, temperature, top_k=50, top_p=0.9, penalty=1.05):
    logits = logits.float().clone()
    if temperature <= 0:
        return int(logits.argmax())
    ids = torch.tensor(sorted(seen), device=logits.device)
    if len(ids):
        picked = logits[ids]
        logits[ids] = torch.where(picked > 0, picked / penalty, picked * penalty)
    values, order = (logits / temperature).topk(top_k)
    probs = values.softmax(-1)
    probs[probs.cumsum(-1) - probs > top_p] = 0  # always keeps the first token
    return int(order[torch.multinomial(probs, 1)])


@torch.inference_mode()
def stream(model, prompt_ids, max_new_tokens, temperature, stop_ids, cancelled):
    """Yield token ids one at a time (OpenMythos.generate only returns at the end)."""
    device = model.embed.weight.device
    cache, seen, pos = {}, set(), 0
    ids = prompt_ids
    for _ in range(max_new_tokens):
        if cancelled():
            return
        with torch.autocast(device.type, torch.bfloat16, enabled=device.type != "cpu"):
            logits = model(
                torch.tensor([ids], device=device), n_loops=1, kv_cache=cache, start_pos=pos
            )[0, -1]
        pos += len(ids)
        token = _sample(logits, seen, temperature)
        if token in stop_ids:
            return
        seen.add(token)
        ids = [token]
        yield token
