"""Run with Python 3.12 after installing faster-whisper into .studio/speech-tools."""
import json
from pathlib import Path
import sys

root = Path(__file__).resolve().parents[1]
tools = root / ".studio" / "speech-tools"
sys.path.insert(0, str(tools))
from faster_whisper import WhisperModel
from faster_whisper.utils import download_model

model = download_model("base", cache_dir=str(root / ".studio" / "speech-models"))
# Verify CPU inference can load all required local files before activating it.
WhisperModel(model, device="cpu", compute_type="int8", cpu_threads=4, local_files_only=True)
config = {"python": sys.executable, "tools": str(tools), "model": model}
(root / ".studio" / "speech-runtime.json").write_text(json.dumps(config, indent=2), encoding="utf-8")
print("Local speech-to-text is installed and verified. No API key is needed.")
