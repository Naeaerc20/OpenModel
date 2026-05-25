FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    NODE_MAJOR=20 \
    HOME=/home/claude

# Node 20 + Claude Code CLI + tini for clean subprocess signaling.
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates gnupg tini \
 && curl -fsSL https://deb.nodesource.com/setup_${NODE_MAJOR}.x | bash - \
 && apt-get install -y --no-install-recommends nodejs \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g @anthropic-ai/claude-code \
 && npm cache clean --force

# UID 1000 matches the typical host user so any bind-mounted dirs keep
# consistent ownership across host and container.
RUN useradd -u 1000 -m -d /home/claude -s /bin/bash claude || true \
 && mkdir -p /home/claude \
 && chown -R 1000:1000 /home/claude

# Seed a minimal .claude.json so the CLI doesn't bail on first boot.
RUN printf '%s\n' '{"hasCompletedOnboarding":true,"customApiKeyResponses":{"approved":["claude-freemodel-rotate"],"rejected":[]}}' > /home/claude/.claude.json \
 && chown 1000:1000 /home/claude/.claude.json

WORKDIR /app

COPY backend/requirements.txt /app/backend/requirements.txt
RUN pip install --no-cache-dir -r /app/backend/requirements.txt

COPY backend /app/backend
COPY frontend /app/frontend
RUN chown -R 1000:1000 /app

ENV PORT=9090

EXPOSE 9090

USER claude

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:9090/api/health', timeout=3).status == 200 else 1)" || exit 1

WORKDIR /app/backend
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "9090", "--proxy-headers", "--forwarded-allow-ips", "*"]
