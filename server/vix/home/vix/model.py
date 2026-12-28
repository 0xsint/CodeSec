"""Loading and generating with Vix."""
import json
from pathlib import Path

import torch
from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig, StoppingCriteria, StoppingCriteriaList

ROOT = Path(__file__).resolve().parent.parent
BASE = "Qwen/Qwen2.5-Coder-1.5B-Instruct"
BASE_3B = "Qwen/Qwen2.5-Coder-3B-Instruct"  # Qwen Research License: non-commercial use only
ADAPTER = ROOT / "model" / "vix-3b"


def base_of(adapter):
    """The base model an adapter was trained on."""
    return json.loads((Path(adapter) / "adapter_config.json").read_text(encoding="utf-8"))["base_model_name_or_path"]


def load_base(name, device):
    """The 1.5B model runs at full quality; bigger ones are compressed to 4 bits to fit an 8 GB card."""
    if device != "cuda":
        return AutoModelForCausalLM.from_pretrained(name, dtype=torch.float32)
    if "1.5B" in name:
        return AutoModelForCausalLM.from_pretrained(name, dtype=torch.bfloat16).to(device)
    four_bit = BitsAndBytesConfig(load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_use_double_quant=True,
                                  bnb_4bit_compute_dtype=torch.bfloat16)
    return AutoModelForCausalLM.from_pretrained(name, dtype=torch.bfloat16, quantization_config=four_bit, device_map={"": 0})


def set_strength(model, strength):
    """Blend the training with the base model: 0 is the untouched base, 1 is the full training."""
    for m in model.modules():
        if isinstance(getattr(m, "scaling", None), dict):
            m.full = getattr(m, "full", None) or dict(m.scaling)
            m.scaling = {k: v * strength for k, v in m.full.items()}


def load(adapter=ADAPTER, device=None, merge=True, base=None, strength=1.0):
    """Load a base model, plus Vix's adapter unless adapter is None.
    With merge=False the adapter stays separate, so it can be switched off (see engine.py)."""
    device = device or ("cuda" if torch.cuda.is_available() else "cpu")
    base = base_of(adapter) if adapter else base or BASE
    tok = AutoTokenizer.from_pretrained(base)
    model = load_base(base, device)
    if adapter:
        from peft import PeftModel
        model = PeftModel.from_pretrained(model, str(adapter))
        if strength != 1:
            set_strength(model, strength)
        if merge and "1.5B" in base:  # merging into a 4-bit model would lose quality
            model = model.merge_and_unload()
    return model.eval(), tok


class _Stop(StoppingCriteria):
    def __init__(self, should_stop):
        self.should_stop = should_stop

    def __call__(self, ids, scores, **kw):
        return torch.full((ids.shape[0],), bool(self.should_stop()), device=ids.device)


def end_ids(tok):
    return [tok.convert_tokens_to_ids("<|im_end|>"), tok.convert_tokens_to_ids("<|endoftext|>")]


@torch.inference_mode()
def generate(model, tok, prompts, max_new_tokens=900, streamer=None, should_stop=None, temperature=None):
    """Generate for a batch of prompts and return the new text of each. Without a temperature it is repeatable."""
    tok.padding_side = "left"
    enc = tok(prompts, return_tensors="pt", padding=True, add_special_tokens=False).to(model.device)
    out = model.generate(
        **enc, max_new_tokens=max_new_tokens, do_sample=temperature is not None, temperature=temperature,
        top_p=0.9 if temperature else None, top_k=None,
        repetition_penalty=1.0, eos_token_id=end_ids(tok), pad_token_id=tok.convert_tokens_to_ids("<|endoftext|>"),
        streamer=streamer, stopping_criteria=StoppingCriteriaList([_Stop(should_stop)]) if should_stop else None)
    return tok.batch_decode(out[:, enc["input_ids"].shape[1]:], skip_special_tokens=True)
