# Luna MCP 工具服务镜像（在 Spark A 上构建、运行）
# 基于 python:3.12-slim；playwright 只用作 CDP 客户端（连 spark-b 的可见浏览器 / A 上的 playwright 容器），不装浏览器本体。
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 TZ=Asia/Shanghai
WORKDIR /srv/luna

COPY requirements.txt .
RUN pip install -r requirements.txt
# 单独一层装后加的依赖，不让上面那层失效（重装全部依赖会顺带升级 fastmcp 等，有风险）
RUN pip install "pypdf>=5,<7" "openpyxl>=3.1,<4"

COPY . .
EXPOSE 8800
CMD ["python", "server.py"]
