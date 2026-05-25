#!/usr/bin/env node
/*
 * OpenModel — rotating proxy for a freemodel-style upstream.
 *
 * Forwards requests to a configurable upstream (e.g. Claude on
 * cc.freemodel.dev or OpenAI-compatible on api.freemodel.dev), rotating
 * to the next key in the pool whenever the upstream returns one of the
 * statuses listed in FREEMODEL_ROTATE_STATUSES (default 401,402).
 *
 * Env:
 *   FREEMODEL_UPSTREAM          upstream base URL (required)
 *   FREEMODEL_PROXY_PORT        listen port (default 8000)
 *   FREEMODEL_PROXY_HOST        bind interface (default 0.0.0.0)
 *   FREEMODEL_KEYS_FILE         newline-separated keys (default /data/keys.txt)
 *   FREEMODEL_STATE_FILE        rotation state JSON (default /data/state.json)
 *   FREEMODEL_ROTATE_STATUSES   CSV of HTTP codes that trigger rotation
 *   FREEMODEL_MAX_BODY_BYTES    max request body size (default 100 MiB)
 *   FREEMODEL_LABEL             human-readable label used in logs
 */
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");

const upstream = new URL(
  process.env.FREEMODEL_UPSTREAM
  || process.env.CLAUDE_FREEMODEL_UPSTREAM
  || "https://cc.freemodel.dev",
);
const port = Number(process.env.FREEMODEL_PROXY_PORT || process.env.CLAUDE_FREEMODEL_PROXY_PORT || "8000");
const bindHost = process.env.FREEMODEL_PROXY_HOST || process.env.CLAUDE_FREEMODEL_PROXY_HOST || "0.0.0.0";
const keysFile = process.env.FREEMODEL_KEYS_FILE || process.env.CLAUDE_FREEMODEL_KEYS_FILE || "/data/keys.txt";
const stateFile = process.env.FREEMODEL_STATE_FILE || process.env.CLAUDE_FREEMODEL_STATE_FILE || "/data/state.json";
const maxBodyBytes = Number(process.env.FREEMODEL_MAX_BODY_BYTES || 100 * 1024 * 1024);
const label = process.env.FREEMODEL_LABEL || "freemodel-rotate";
const rotateStatuses = new Set(
  (process.env.FREEMODEL_ROTATE_STATUSES || process.env.CLAUDE_FREEMODEL_ROTATE_STATUSES || "401,402")
    .split(",").map((v) => Number(v.trim())).filter(Number.isInteger),
);

function parseKeysText(raw) {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

function loadKeys() {
  let keys = [];
  try { keys = parseKeysText(fs.readFileSync(keysFile, "utf8")); }
  catch (error) {
    if (error.code !== "ENOENT") throw new Error(`Cannot read keys file ${keysFile}: ${error.message}`);
  }
  if (keys.length === 0) throw new Error(`No API keys found in ${keysFile}.`);
  return keys;
}

function loadState(keysLength) {
  try {
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const activeIndex = Number(state.activeIndex);
    if (Number.isInteger(activeIndex) && activeIndex >= 0) {
      return { activeIndex: activeIndex % keysLength };
    }
  } catch { /* fresh */ }
  return { activeIndex: 0 };
}

function saveState(activeIndex) {
  const dir = path.dirname(stateFile);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${stateFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ activeIndex }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, stateFile);
}

function keyLabel(key) {
  return crypto.createHash("sha256").update(key).digest("hex").slice(0, 8);
}

function filteredRequestHeaders(sourceHeaders, key, bodyLength) {
  const headers = { ...sourceHeaders };
  delete headers.host;
  delete headers.connection;
  delete headers["proxy-authorization"];
  delete headers["proxy-connection"];
  delete headers["transfer-encoding"];
  if (headers.authorization) {
    headers.authorization = `Bearer ${key}`;
    delete headers["x-api-key"];
  } else {
    headers["x-api-key"] = key;
    delete headers.authorization;
  }
  headers.host = upstream.host;
  headers["content-length"] = String(bodyLength);
  return headers;
}

function filteredResponseHeaders(sourceHeaders, bodyLength) {
  const headers = { ...sourceHeaders };
  delete headers.connection;
  delete headers["keep-alive"];
  delete headers["proxy-authenticate"];
  delete headers["proxy-authorization"];
  delete headers["transfer-encoding"];
  if (bodyLength !== undefined) headers["content-length"] = String(bodyLength);
  return headers;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBodyBytes) {
        reject(new Error(`Body exceeds ${maxBodyBytes} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks, size)));
    req.on("error", reject);
  });
}

function collectResponseBody(response) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    response.on("data", (chunk) => chunks.push(chunk));
    response.on("end", () => resolve(Buffer.concat(chunks)));
    response.on("error", reject);
  });
}

function forwardOnce(req, body, key) {
  return new Promise((resolve, reject) => {
    const target = new URL(req.url, upstream);
    const transport = target.protocol === "http:" ? http : https;
    const upstreamReq = transport.request(
      target,
      { method: req.method, headers: filteredRequestHeaders(req.headers, key, body.length) },
      (upstreamRes) => resolve(upstreamRes),
    );
    upstreamReq.on("error", reject);
    if (body.length > 0) upstreamReq.write(body);
    upstreamReq.end();
  });
}

async function handle(req, res) {
  if (req.url === "/healthz") {
    let keyCount = 0;
    try { keyCount = loadKeys().length; } catch { /* ignore */ }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, upstream: upstream.href, label, keys: keyCount }));
    return;
  }
  if (req.url === "/_status") {
    let keyCount = 0, activeIndex = 0;
    try { keyCount = loadKeys().length; activeIndex = loadState(keyCount).activeIndex; } catch {}
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ label, upstream: upstream.href, keys: keyCount, activeIndex }));
    return;
  }

  let body;
  try { body = await readBody(req); }
  catch (error) {
    if (!res.headersSent) {
      res.writeHead(413, { "content-type": "text/plain" });
      res.end(error.message);
    }
    return;
  }

  let keys;
  try { keys = loadKeys(); }
  catch (error) {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end(error.message);
    return;
  }

  let { activeIndex } = loadState(keys.length);
  let lastRotateResponse = null;

  for (let attempt = 0; attempt < keys.length; attempt += 1) {
    const index = (activeIndex + attempt) % keys.length;
    const key = keys[index];

    let upstreamRes;
    try { upstreamRes = await forwardOnce(req, body, key); }
    catch (error) {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end(`Upstream request failed: ${error.message}`);
      return;
    }

    if (rotateStatuses.has(upstreamRes.statusCode) && attempt + 1 < keys.length) {
      const errorBody = await collectResponseBody(upstreamRes);
      lastRotateResponse = { response: upstreamRes, body: errorBody };
      const nextIndex = (index + 1) % keys.length;
      saveState(nextIndex);
      console.error(`[${label}] upstream ${upstreamRes.statusCode}; rotating ${keyLabel(key)} -> index ${nextIndex}`);
      continue;
    }

    if (rotateStatuses.has(upstreamRes.statusCode)) {
      const errorBody = await collectResponseBody(upstreamRes);
      lastRotateResponse = { response: upstreamRes, body: errorBody };
      break;
    }

    if (index !== activeIndex) saveState(index);
    res.writeHead(upstreamRes.statusCode || 502, filteredResponseHeaders(upstreamRes.headers));
    upstreamRes.pipe(res);
    return;
  }

  const finalResponse = lastRotateResponse && lastRotateResponse.response;
  const finalBody = (lastRotateResponse && lastRotateResponse.body) || Buffer.from("All API keys exhausted");
  res.writeHead(
    (finalResponse && finalResponse.statusCode) || 402,
    filteredResponseHeaders((finalResponse && finalResponse.headers) || {}, finalBody.length),
  );
  res.end(finalBody);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    console.error(`[${label}] ${error.stack || error.message}`);
    if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
    res.end("Internal proxy error");
  });
});

server.listen(port, bindHost, () => {
  console.error(`[${label}] listening on http://${bindHost}:${port}`);
  console.error(`[${label}] upstream ${upstream.href}`);
  console.error(`[${label}] keys file ${keysFile}`);
});

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    console.error(`[${label}] received ${sig}, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
