"""Asset making: pictures from a small local diffusion model, sounds from plain maths."""
import math
import random
import struct
import wave

IMAGE_MODEL = "SimianLuo/LCM_Dreamshaper_v7"
STYLES = {  # style: (prompt template, size to generate, final size, cut out the background)
    "sprite": ("{}, pixel art game sprite, single object, centered, full view, isolated on a pure white background, white backdrop", (512, 512), (128, 128), True),
    "icon": ("{}, cute flat vector icon, sticker, single object, centered, simple shapes, isolated on a pure white background, white backdrop", (512, 512), (256, 256), True),
    "background": ("game background art, {}, wide scenery, no characters, detailed, soft light", (768, 512), (768, 512), False),
    "picture": ("cute digital illustration of {}, detailed, soft light", (512, 512), (512, 512), False),
}
SOUNDS = ("jump", "coin", "laser", "explosion", "powerup", "hurt", "click", "win")
RATE = 22050
_pipe = None


class AssetError(ValueError):
    pass


def _load():
    global _pipe
    if _pipe is None:
        import torch
        from diffusers import LatentConsistencyModelPipeline
        gpu = torch.cuda.is_available()
        # The safety checker stays on: blocked pictures are never saved.
        pipe = LatentConsistencyModelPipeline.from_pretrained(IMAGE_MODEL, dtype=torch.float16 if gpu else torch.float32)
        if pipe.safety_checker is None:
            raise AssetError("the picture safety filter could not be loaded")
        pipe.set_progress_bar_config(disable=True)
        _pipe = pipe.to("cuda" if gpu else "cpu")
    return _pipe


def cut_out(img, tolerance=48):
    """Make the plain background transparent by flood filling from the edges.
    Returns the picture unchanged if that would remove almost nothing or almost everything."""
    from PIL import Image, ImageDraw
    rgb = img.convert("RGB")
    marker = (255, 0, 254)
    w, h = rgb.size
    edge = [(x, y) for x in range(0, w, 16) for y in (0, h - 1)] + [(x, y) for y in range(0, h, 16) for x in (0, w - 1)]
    corners = [rgb.getpixel(p) for p in ((0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1))]
    plain = tuple(sorted(c[i] for c in corners)[1] for i in range(3))
    for p in edge:
        px = rgb.getpixel(p)
        if px != marker and sum(abs(a - b) for a, b in zip(px, plain)) < 120:
            ImageDraw.floodfill(rgb, p, marker, thresh=tolerance)
    data = rgb.tobytes()
    mask = bytes(0 if data[i:i + 3] == b"\xff\x00\xfe" else 255 for i in range(0, len(data), 3))
    if not 0.15 < mask.count(0) / len(mask) < 0.96:
        return img
    out = img.convert("RGBA")
    out.putalpha(Image.frombytes("L", rgb.size, mask))
    return out


def drop_specks(img, keep=0.05):
    """Remove loose bits that are much smaller than the main shape."""
    import numpy as np
    from PIL import Image
    small = img.getchannel("A").resize((128, 128), Image.BOX)
    solid = np.asarray(small) > 60
    label, sizes = np.zeros(solid.shape, int), [0]
    for y, x in zip(*np.nonzero(solid)):
        if label[y, x]:
            continue
        sizes.append(0)
        label[y, x], stack = len(sizes) - 1, [(y, x)]
        while stack:
            a, b = stack.pop()
            sizes[-1] += 1
            for c, d in ((a + 1, b), (a - 1, b), (a, b + 1), (a, b - 1)):
                if 0 <= c < 128 and 0 <= d < 128 and solid[c, d] and not label[c, d]:
                    label[c, d] = len(sizes) - 1
                    stack.append((c, d))
    good = np.array([n >= keep * max(sizes) and i > 0 for i, n in enumerate(sizes)])[label]
    mask = Image.fromarray((good * 255).astype("uint8")).resize(img.size, Image.NEAREST)
    img.putalpha(Image.composite(img.getchannel("A"), Image.new("L", img.size, 0), mask))
    return img


def draw(style, prompt, seed=None):
    """Return a PIL image."""
    import torch
    from PIL import Image
    template, (w, h), final, cut = STYLES[style]
    pipe = _load()
    # The filter sometimes blocks harmless pictures, so try other seeds. Every attempt is checked.
    for attempt in range(3):
        gen = torch.Generator("cpu").manual_seed(random.randrange(2**31) if seed is None else seed + attempt)
        try:
            res = pipe(prompt=template.format(prompt), width=w, height=h, num_inference_steps=6, guidance_scale=8.0, generator=gen)
        except torch.OutOfMemoryError:
            torch.cuda.empty_cache()
            raise AssetError("there is not enough free GPU memory to draw this") from None
        if not res.nsfw_content_detected[0]:
            break
    else:
        raise AssetError("the safety filter blocked this picture")
    img = res.images[0]
    if cut:
        img = cut_out(img)
        if img.mode == "RGBA":
            img = drop_specks(img)
    if style == "sprite":  # snap to a chunky pixel grid
        small = img.resize((64, 64), Image.BOX)
        alpha = small.convert("RGBA").getchannel("A").point(lambda a: 255 if a > 127 else 0)
        small = small.convert("RGB").quantize(24).convert("RGBA")
        small.putalpha(alpha)
        return small.resize(final, Image.NEAREST)
    return img.resize(final, Image.LANCZOS) if img.size != final else img


def _tone(freqs, length, shape="square", volume=0.35, noise=0.0, decay=3.0):
    """Sweep through freqs over length seconds with a fading envelope."""
    n, phase, out, rng, held = int(RATE * length), 0.0, [], random.Random(7), 0.0
    for i in range(n):
        t = i / n
        pos = t * (len(freqs) - 1)
        k = min(int(pos), len(freqs) - 2)
        phase += (freqs[k] + (freqs[k + 1] - freqs[k]) * (pos - k)) / RATE
        s = math.sin(2 * math.pi * phase)
        s = (1.0 if s >= 0 else -1.0) * 0.6 if shape == "square" else s
        if i % max(1, int(1 + 12 * t)) == 0:
            held = rng.uniform(-1, 1)
        s = s * (1 - noise) + held * noise
        out.append(s * volume * min(1, i / 60) * math.exp(-decay * t) * (1 - t))
    return out


def synth(kind):
    if kind not in SOUNDS:
        raise AssetError(f"sound must be one of: {', '.join(SOUNDS)}")
    return {
        "jump": lambda: _tone([260, 720], 0.25),
        "coin": lambda: _tone([988, 988], 0.08, decay=0.5) + _tone([1319, 1319], 0.35),
        "laser": lambda: _tone([1500, 180], 0.25),
        "explosion": lambda: _tone([120, 40], 0.8, "sine", 0.7, noise=0.85),
        "powerup": lambda: sum((_tone([f, f], 0.09, decay=0.8) for f in (392, 523, 659, 784, 1047)), []),
        "hurt": lambda: _tone([420, 110], 0.3, noise=0.35),
        "click": lambda: _tone([1100, 700], 0.05, "sine", 0.5),
        "win": lambda: sum((_tone([f, f], d, decay=1.5) for f, d in ((523, .13), (659, .13), (784, .13), (1047, .5))), []),
    }[kind]()


def save_sound(path, kind):
    data = synth(kind)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(b"".join(struct.pack("<h", int(max(-1, min(1, s)) * 32767)) for s in data))
    return len(data) / RATE
