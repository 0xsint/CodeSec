import os

# An optional system package tries to load GPU add-ons that are not installed on Windows.
os.environ.setdefault("USE_HUB_KERNELS", "NO")
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
