FROM node:20-alpine

ENV NODE_ENV=production

WORKDIR /app

COPY proxy.js /app/proxy.js

# node:20-alpine already ships a `node` user at UID 1000. Reuse it so the
# bind-mounted /data ends up owned by 1000:1000 on the host.
RUN mkdir -p /data && chown -R 1000:1000 /app /data

USER 1000:1000

ENV FREEMODEL_PROXY_HOST=0.0.0.0 \
    FREEMODEL_KEYS_FILE=/data/keys.txt \
    FREEMODEL_STATE_FILE=/data/state.json

EXPOSE 8000

# Healthcheck reads port from env to work for either provider instance.
HEALTHCHECK --interval=20s --timeout=4s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${FREEMODEL_PROXY_PORT:-8000}/healthz" >/dev/null || exit 1

CMD ["node", "/app/proxy.js"]
