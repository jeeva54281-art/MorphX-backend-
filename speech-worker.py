"""Local-only Whisper worker. Audio stays in memory and is never logged."""
import io
import json
import os
import sys

sys.stdin.reconfigure(encoding="utf-8")
sys.stdout.reconfigure(encoding="utf-8")
sys.path.insert(0, sys.argv[1])
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"
from faster_whisper import WhisperModel
from faster_whisper.audio import decode_audio
import base64

model = WhisperModel(sys.argv[2], device="cpu", compute_type="int8", cpu_threads=4,
                     local_files_only=True)
print(json.dumps({"ready": True}), flush=True)
for line in sys.stdin:
    request = {}
    try:
        request = json.loads(line)
        audio = decode_audio(io.BytesIO(base64.b64decode(request["audio"], validate=True)))
        duration = len(audio) / 16000
        if duration > 65:
            raise ValueError("duration")
        segments, info = model.transcribe(
            audio, language=request.get("language") or "en", beam_size=3,
            condition_on_previous_text=False, vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 400, "speech_pad_ms": 150})
        text = " ".join(s.text.strip() for s in segments
                        if s.no_speech_prob < .65 and s.avg_logprob > -1.2).strip()
        result = {"id": request["id"], "text": text, "duration": round(duration, 2)}
    except Exception:
        result = {"id": request.get("id"), "error": "The recording could not be transcribed. Hold the orb and try again."}
    print(json.dumps(result, ensure_ascii=False), flush=True)
