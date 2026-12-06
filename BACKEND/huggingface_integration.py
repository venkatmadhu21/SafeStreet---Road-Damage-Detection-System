"""
Hugging Face model store for SafeStreet.

Model weights are resolved in this order:
  1. a real weights file in BACKEND/models (or MODEL_CACHE_DIR)
  2. download from the Hugging Face Hub

A file counts as "real" only if it is not a Git LFS pointer (a ~130 byte text file that is
what you get when a repo is cloned/built without `git lfs pull`) and is larger than MIN_BYTES.
That was the usual reason models "worked locally but not after deployment".

Environment variables:
  HF_TOKEN            access token (needed for private model repos)
  HF_REPO_OWNER       default "venkatmadhu"
  HF_REPO_YOLO / HF_REPO_VIT / HF_REPO_ROAD   override the full repo id for a model
  MODEL_CACHE_DIR     where to store downloaded weights (default: BACKEND/models, falls back to /tmp)
"""

import json
import os
import sys
import tempfile

import requests

REPO_OWNER = os.environ.get("HF_REPO_OWNER", "venkatmadhu")
MODEL_REPOS = {
    "yolo": os.environ.get("HF_REPO_YOLO", f"{REPO_OWNER}/safestreet-yolo"),
    "vit": os.environ.get("HF_REPO_VIT", f"{REPO_OWNER}/safestreet-vit"),
    "road_classifier": os.environ.get("HF_REPO_ROAD", f"{REPO_OWNER}/safestreet-road-classifier"),
}
MODEL_FILENAMES = {
    "yolo": "best.pt",
    "vit": "best_vit_multi_label.pth",
    "road_classifier": "road.pth",
}

BACKEND_DIR = os.path.dirname(os.path.abspath(__file__))
MODELS_DIR = os.path.join(BACKEND_DIR, "models")
MIN_BYTES = 1_000_000  # real weights are many MB; pointers/HTML error pages are tiny
HF_TOKEN = os.environ.get("HF_TOKEN", "")


def _is_real_weights(path):
    """True if path exists, is big enough and is not a Git LFS pointer."""
    try:
        if not os.path.isfile(path) or os.path.getsize(path) < MIN_BYTES:
            return False
        with open(path, "rb") as f:
            return not f.read(64).startswith(b"version https://git-lfs")
    except OSError:
        return False


def _writable_dir():
    """Directory where downloaded weights are stored."""
    candidates = [os.environ.get("MODEL_CACHE_DIR"), MODELS_DIR,
                  os.path.join(tempfile.gettempdir(), "safestreet-models")]
    for d in candidates:
        if not d:
            continue
        try:
            os.makedirs(d, exist_ok=True)
            probe = os.path.join(d, ".write_test")
            with open(probe, "w") as f:
                f.write("ok")
            os.remove(probe)
            return d
        except OSError:
            continue
    raise RuntimeError("No writable directory available for model weights")


def _download(url, dest, token=None):
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    tmp = dest + ".part"
    with requests.get(url, headers=headers, stream=True, timeout=60, allow_redirects=True) as r:
        r.raise_for_status()
        with open(tmp, "wb") as f:
            for chunk in r.iter_content(chunk_size=1024 * 1024):
                if chunk:
                    f.write(chunk)
    if os.path.getsize(tmp) < MIN_BYTES:
        os.remove(tmp)
        raise RuntimeError(f"Downloaded file from {url} is too small to be a model")
    os.replace(tmp, dest)  # atomic: a crashed download never leaves a half-written weights file


def get_model_path(model_type):
    """Return a path to usable weights for model_type, downloading from the Hub if needed.

    Raises FileNotFoundError with an actionable message if the weights cannot be found or downloaded.
    """
    if model_type not in MODEL_FILENAMES:
        raise ValueError(f"Unknown model type: {model_type}")
    filename = MODEL_FILENAMES[model_type]

    for d in (os.environ.get("MODEL_CACHE_DIR"), MODELS_DIR,
              os.path.join(tempfile.gettempdir(), "safestreet-models")):
        if d and _is_real_weights(os.path.join(d, filename)):
            return os.path.join(d, filename)

    repo = MODEL_REPOS[model_type]
    url = f"https://huggingface.co/{repo}/resolve/main/{filename}"
    dest = os.path.join(_writable_dir(), filename)
    print(f"[models] {filename} missing or an LFS pointer - downloading {url}", file=sys.stderr)
    try:
        _download(url, dest, HF_TOKEN)
    except Exception as e:
        raise FileNotFoundError(
            f"Could not load '{filename}': no valid local file and download from {repo} failed ({e}). "
            f"Set HF_TOKEN if the repo is private, or run `git lfs pull` before deploying."
        ) from e
    return dest


def download_all_models():
    results = {}
    for model_type in MODEL_FILENAMES:
        try:
            results[model_type] = get_model_path(model_type)
        except Exception as e:
            results[model_type] = f"ERROR: {e}"
    return results


if __name__ == "__main__":
    print(json.dumps(download_all_models(), indent=2))
