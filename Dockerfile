# Backend image for any container host (Render - see render.yaml - or Hugging Face Spaces with SDK: docker).
FROM node:20-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip python3-venv libgl1 libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY BACKEND/requirements.txt ./requirements.txt
RUN python3 -m venv /opt/venv && /opt/venv/bin/pip install --no-cache-dir \
      torch torchvision --index-url https://download.pytorch.org/whl/cpu \
    && /opt/venv/bin/pip install --no-cache-dir -r requirements.txt

# Bake the CLIP road-check model into the image so the first request isn't slow
ENV HF_HOME=/opt/hf
RUN /opt/venv/bin/python -c "from transformers import CLIPModel, CLIPProcessor; m='openai/clip-vit-base-patch32'; CLIPProcessor.from_pretrained(m); CLIPModel.from_pretrained(m)"

COPY BACKEND/package*.json ./
RUN npm ci --omit=dev
COPY BACKEND/ ./

# Defaults suit Hugging Face Spaces (port 7860). Render overrides PORT (render.yaml sets 10000) and MODEL_CACHE_DIR.
# Model weights (YOLO, ViT, road CNN) are not baked in: they are used from the repo if present, otherwise
# downloaded from the Hugging Face Hub on first start (needs HF_TOKEN for private repos) into MODEL_CACHE_DIR.
ENV PORT=7860 NODE_ENV=production PYTHON_BIN=/opt/venv/bin/python PYTHONUNBUFFERED=1     MODEL_CACHE_DIR=/tmp/models YOLO_CONFIG_DIR=/tmp/ultralytics HOME=/tmp HF_HOME=/opt/hf
EXPOSE 7860
CMD ["node", "server.js"]
