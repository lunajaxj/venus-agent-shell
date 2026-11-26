# Venus 语音识别服务：SenseVoice-Small（FunASR）纯 CPU 推理，OpenAI 兼容接口
#   POST /v1/audio/transcriptions  (multipart: file, model, language, response_format)
#   GET  /health
# 部署在 Spark A :8890，容器限内存，避免和 GLM 抢内存。
import os
import re
import subprocess
import tempfile
import threading
import time

import numpy as np
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import PlainTextResponse

MODEL_DIR = os.environ.get("STT_MODEL_DIR", "/models")
THREADS = int(os.environ.get("STT_THREADS", "4"))

app = FastAPI(title="venus-stt")
_model = None
_lock = threading.Lock()


def get_model():
    global _model
    if _model is None:
        import torch
        from funasr import AutoModel

        torch.set_num_threads(THREADS)
        _model = AutoModel(
            model="iic/SenseVoiceSmall",
            vad_model="fsmn-vad",
            vad_kwargs={"max_single_segment_time": 30000},
            device="cpu",
            disable_update=True,
            hub="ms",
        )
    return _model


def decode_audio(data: bytes) -> np.ndarray:
    # 任意格式（webm/opus、wav、mp3、m4a…）→ 16 kHz 单声道 float32
    with tempfile.NamedTemporaryFile(suffix=".bin") as f:
        f.write(data)
        f.flush()
        p = subprocess.run(
            ["ffmpeg", "-nostdin", "-v", "error", "-i", f.name, "-f", "f32le", "-ac", "1", "-ar", "16000", "-"],
            capture_output=True,
            timeout=120,
        )
    if p.returncode != 0:
        raise HTTPException(400, "音频解码失败：" + p.stderr.decode(errors="ignore")[:300])
    return np.frombuffer(p.stdout, dtype=np.float32)


_TAG = re.compile(r"<\|[^|]*\|>")


def clean(text: str) -> str:
    # 去掉 SenseVoice 的 <|zh|><|NEUTRAL|><|Speech|><|withitn|> 之类标签
    return _TAG.sub("", text).strip()


LANGS = {"zh", "en", "yue", "ja", "ko", "auto"}


@app.get("/health")
def health():
    return {"ok": True, "loaded": _model is not None}


@app.post("/v1/audio/transcriptions")
async def transcribe(
    file: UploadFile = File(...),
    model: str = Form("whisper-1"),
    language: str = Form("auto"),
    response_format: str = Form("json"),
):
    data = await file.read()
    if not data:
        raise HTTPException(400, "空文件")
    audio = decode_audio(data)
    dur = len(audio) / 16000
    if dur < 0.2:
        return {"text": ""} if response_format != "text" else PlainTextResponse("")
    lang = language if language in LANGS else "auto"
    t0 = time.time()
    with _lock:
        res = get_model().generate(input=audio, cache={}, language=lang, use_itn=True, batch_size_s=60, merge_vad=True, merge_length_s=15)
    text = "".join(clean(r.get("text", "")) for r in res)
    print(f"[stt] {dur:.1f}s audio -> {len(text)} chars in {time.time() - t0:.2f}s", flush=True)
    if response_format == "text":
        return PlainTextResponse(text)
    if response_format == "verbose_json":
        return {"text": text, "language": lang, "duration": dur}
    return {"text": text}


if __name__ == "__main__":
    import uvicorn

    threading.Thread(target=get_model, daemon=True).start()  # 预加载模型
    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("STT_PORT", "8890")))
