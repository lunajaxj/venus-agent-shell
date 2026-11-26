# Venus 语音识别服务镜像（Spark A，aarch64，纯 CPU）
# torch 2.5.1 是 PyPI 上最后一版纯 CPU 的 aarch64 轮子，体积小；走清华镜像，不经代理。
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 TZ=Asia/Shanghai \
    PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple \
    MODELSCOPE_CACHE=/models HF_HUB_OFFLINE=1
RUN sed -i 's@deb.debian.org@mirrors.tuna.tsinghua.edu.cn@g' /etc/apt/sources.list.d/debian.sources \
 && apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
RUN pip install torch==2.5.1 torchaudio==2.5.1 \
 && pip install funasr modelscope fastapi uvicorn python-multipart numpy

WORKDIR /srv/stt
COPY server.py .
EXPOSE 8890
CMD ["python", "server.py"]
