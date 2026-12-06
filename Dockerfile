# Backend image for Hugging Face Spaces (SDK: docker) or any container host.
FROM node:20-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip python3-venv libgl1 libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY BACKEND/requirements.txt ./requirements.txt
RUN python3 -m venv /opt/venv && /opt/venv/bin/pip install --no-cache-dir \
      torch torchvision --index-url https://download.pytorch.org/whl/cpu \
    && /opt/venv/bin/pip install --no-cache-dir -r requirements.txt

COPY BACKEND/package*.json ./
RUN npm ci --omit=dev
COPY BACKEND/ ./

# HF Spaces expects the app on 7860; storage is /tmp in production (see server.js)
ENV PORT=7860 NODE_ENV=production PYTHON_BIN=/opt/venv/bin/python \
    MODEL_CACHE_DIR=/tmp/models YOLO_CONFIG_DIR=/tmp/ultralytics HOME=/tmp
EXPOSE 7860
CMD ["node", "server.js"]
