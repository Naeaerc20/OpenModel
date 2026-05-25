<div align="center">

# 🧠 OpenModel

### ⚡ A two-engine reasoning console for **Claude Opus 4.7** & **OpenAI GPT-5.5**

*Auto-rotating API keys through a [freemodel](https://freemodel.dev/invite/FRE-56fe3d8b)-style upstream.*
*Self-contained Docker deployment — clone, run, paste your keys, done.*

---

![Docker](https://img.shields.io/badge/Docker-2496ED?style=for-the-badge&logo=docker&logoColor=white)
![Python](https://img.shields.io/badge/Python-3776AB?style=for-the-badge&logo=python&logoColor=white)
![FastAPI](https://img.shields.io/badge/FastAPI-009688?style=for-the-badge&logo=fastapi&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-339933?style=for-the-badge&logo=node.js&logoColor=white)
![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge)

</div>

---

## 📑 Table of Contents

- [🏗️ Architecture](#️-architecture)
- [⚙️ How it works](#️-how-it-works)
- [🚀 Quickstart](#-quickstart)
- [📦 Requirements](#-requirements)
- [🔄 Daily use](#-daily-use)
- [🖥️ The UI](#️-the-ui)
- [📁 Layout on disk](#-layout-on-disk)
- [🔧 Configuration](#-configuration)
- [🌐 HTTP API](#-http-api)
- [🔒 Security notes](#-security-notes)
- [🩺 Troubleshooting](#-troubleshooting)
- [📜 License](#-license)

---

## 🏗️ Architecture

```
 🌐 Browser  ─►  http://localhost:9090  (FastAPI + UI, container `app`)
                         │
            ┌────────────┴────────────┐
            │                         │
            ▼                         ▼
  🔵 proxy-claude :8789       🟢 proxy-codex :8787
     rotating key pool             rotating key pool
            │                         │
            ▼                         ▼
  ☁️ cc.freemodel.dev          ☁️ api.freemodel.dev
  (Anthropic Messages API)     (OpenAI Chat Completions API)
```

---

## ⚙️ How it works

OpenModel routes each provider through a small Node proxy that holds a rotating
pool of keys and forwards requests upstream:

- 🤖 **Claude path** — spawns the official `@anthropic-ai/claude-code` CLI inside
  the container with `ANTHROPIC_BASE_URL=http://proxy-claude:8789`. The upstream
  sees a fully authentic CLI request (TLS fingerprint, headers, body shape); the
  proxy injects whichever key is currently active and rotates on `401`/`402`.
- 💬 **GPT path** — direct OpenAI-compatible HTTP through `proxy-codex`. Rotates
  on `401`/`402`/`429`.

> 💡 Both backends emit the same SSE event shape to the browser, so the UI doesn't
> care which engine is running.

---

## 🚀 Quickstart

```bash
git clone https://github.com/Naeaerc20/OpenModel.git
cd OpenModel
./setup.sh
# 🔑 Paste your freemodel token (works for both Claude and GPT/Codex),
#    optionally add more tokens for rotation, pick a port — you're up.
```

🌐 Open <http://localhost:9090> (or whichever port you picked).

---

## 📦 Requirements

- 🐳 **Docker 20.10+** with the `compose` plugin (or legacy `docker-compose`)
- ✨ That's it. Node, Python, and the Claude CLI all live inside the containers.

---

## 🔄 Daily use

```bash
./start.sh                              # ▶️  bring everything up
./stop.sh                               # ⏹️  stop and remove containers (data preserved)
docker compose logs -f app              # 📋  tail the app logs
docker compose logs -f proxy-claude     # 🔍  tail Claude rotation logs
```

---

## 🖥️ The UI

- 🔀 **Model switcher** — top bar, toggle between OPUS-4.7 and GPT-5.5 mid-session.
- 💨 **Streaming chat** — markdown, syntax highlighting, code-block copy buttons.
- 🔐 **Settings → API Keys** — paste keys per provider, see the active rotation
  index, hit *Rotate now* to advance manually. The proxy reloads the keys file on
  every request, so changes take effect instantly.
- 💾 **Settings → Data** — export the current chat as Markdown, dump every chat
  as JSON, or wipe local storage.

---

## 📁 Layout on disk

```
OpenModel/
├── 📂 app/                  # FastAPI gateway + UI (Python image)
│   ├── backend/main.py
│   ├── frontend/index.html
│   └── frontend/assets/
├── 📂 proxy/                # Same image, two compose services
│   ├── Dockerfile
│   └── proxy.js
├── 📂 data/                 # Bind-mounted into the containers (gitignored)
│   ├── proxy-claude/
│   │   ├── 🔑 keys.txt      # one key per line; '#' = comment
│   │   └── state.json       # active rotation index
│   ├── proxy-codex/
│   │   ├── 🔑 keys.txt
│   │   └── state.json
│   └── claude-home/         # /home/claude/.claude inside the app container
├── 🐙 docker-compose.yml
├── ⚙️  setup.sh
├── ▶️  start.sh
└── ⏹️  stop.sh
```

---

## 🔧 Configuration

Everything in `.env` (run `./setup.sh` once to seed it from `.env.example`):

| 🏷️ Variable | 🎯 Default | 📝 Purpose |
|---|---|---|
| `UI_PORT` | `9090` | 🌐 Host port for the chat UI |
| `CLAUDE_UPSTREAM_URL` | `https://cc.freemodel.dev` | ☁️ Upstream `proxy-claude` forwards to |
| `CODEX_UPSTREAM_URL` | `https://api.freemodel.dev` | ☁️ Upstream `proxy-codex` forwards to |
| `CLAUDE_ROTATE_STATUSES` | `401,402` | 🔄 HTTP codes that trigger Claude key rotation |
| `CODEX_ROTATE_STATUSES` | `401,402,429` | 🔄 HTTP codes that trigger GPT key rotation |
| `CLAUDE_MODEL` | `opus` | 🤖 Alias passed to the Claude CLI (`opus` or `sonnet`) |
| `OPENAI_MODEL` | `gpt-5.5` | 💬 Model name passed to OpenAI Chat Completions |
| `ADMIN_TOKEN` | *(empty)* | 🔒 If set, `X-Admin-Token` header required for the keys API |
| `LOG_LEVEL` | `INFO` | 📋 Backend log level |

---

## 🌐 HTTP API

If you'd rather hit the backend directly:

```bash
# 📋 List models
curl http://localhost:9090/api/models

# 💬 Chat (SSE stream)
curl -N -X POST http://localhost:9090/api/chat \
  -H 'content-type: application/json' \
  -d '{
        "chat_id": "demo",
        "model": "opus-4.7",
        "messages": [{"role":"user","content":"Hi"}]
      }'

# 🔍 Inspect keys (returns fingerprints, never the raw key)
curl http://localhost:9090/api/admin/keys/claude

# ✏️ Replace keys
curl -X PUT http://localhost:9090/api/admin/keys/codex \
  -H 'content-type: application/json' \
  -d '{"keys":"fe_oa_one\nfe_oa_two\n"}'

# 🔄 Force-rotate
curl -X POST http://localhost:9090/api/admin/keys/claude/rotate
```

> 🔐 With `ADMIN_TOKEN` set, add `-H "X-Admin-Token: <token>"` to admin requests.

---

## 🔒 Security notes

- 🛡️ `data/proxy-claude/keys.txt` and `data/proxy-codex/keys.txt` are created with
  mode `600` and are gitignored. **Don't commit them.**
- ⚠️ The bundled UI assumes local trust. For internet-exposed deployments:
  - ✅ Set `ADMIN_TOKEN` and put a reverse proxy in front, **or**
  - 🚫 Block `/api/admin/*` at the proxy layer.
- 👁️‍🗨️ The keys panel never echoes raw keys back over HTTP — only fingerprints
  (first 6 and last 4 chars) plus length.

---

## 🩺 Troubleshooting

| 🚨 Symptom | 🔎 Likely cause |
|---|---|
| `setup.sh` reports `docker daemon not reachable` | 🐳 Docker isn't running, or your user isn't in the `docker` group. |
| Health check timeout | 🔑 One of the proxies has no keys — check `data/proxy-*/keys.txt`. |
| `401 Unauthorized` from upstream | 🪫 All keys exhausted. Add fresh ones via the UI or rewrite `keys.txt`. |
| Port already in use | 🔌 Another service is on `UI_PORT`. Re-run `./setup.sh` and pick a different port. |

---

## 📜 License

<div align="center">

**MIT** — see [LICENSE](LICENSE).

---

<sub>Made with ❤️ for the dual-engine reasoning crowd.</sub>

</div>
