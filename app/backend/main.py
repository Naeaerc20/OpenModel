"""OpenModel backend — multi-provider chat gateway.

Routes incoming /api/chat requests to either the Anthropic Claude CLI
(spawned as a subprocess, talking to proxy-claude) or the OpenAI-compatible
chat completions endpoint at proxy-codex. In both cases the upstream is
the freemodel rotating proxy that rotates API keys on quota errors.

Two streaming paths produce a unified SSE shape the frontend already
understands (Anthropic message events).
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import signal
import time
import uuid
from contextlib import suppress
from pathlib import Path
from typing import Any, AsyncIterator, Awaitable, Callable

import httpx
from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)
log = logging.getLogger("openmodel")

# Anthropic (Claude CLI) path
ANTHROPIC_BASE = os.getenv("ANTHROPIC_BASE_URL", "http://proxy-claude:8789").rstrip("/")
ANTHROPIC_KEY = os.getenv("ANTHROPIC_API_KEY", "openmodel-claude-rotate")
CLAUDE_BIN = os.getenv("CLAUDE_BIN", "claude")
CLAUDE_MODEL_ALIAS = os.getenv("CLAUDE_MODEL", "opus")

# OpenAI / codex path
OPENAI_BASE = os.getenv("OPENAI_BASE_URL", "http://proxy-codex:8787").rstrip("/")
OPENAI_KEY = os.getenv("OPENAI_API_KEY", "openmodel-codex-rotate")
OPENAI_MODEL_ID = os.getenv("OPENAI_MODEL", "gpt-5.5")

# Admin
ADMIN_TOKEN = os.getenv("ADMIN_TOKEN", "").strip()
KEYS_DIR_CLAUDE = Path(os.getenv("KEYS_DIR_CLAUDE", "/data/proxy-claude"))
KEYS_DIR_CODEX = Path(os.getenv("KEYS_DIR_CODEX", "/data/proxy-codex"))

FRONTEND_DIR = Path(__file__).resolve().parent.parent / "frontend"
HOME = Path(os.getenv("HOME", str(Path.home())))
SESSION_STORE_PATH = Path(
    os.getenv("OPENMODEL_SESSION_STORE", str(HOME / ".claude" / "openmodel-sessions.json"))
)
CLI_STARTUP_TIMEOUT = float(os.getenv("CLI_STARTUP_TIMEOUT", "60"))
CLI_TOTAL_TIMEOUT = float(os.getenv("CLI_TOTAL_TIMEOUT", "900"))
HTTP_TIMEOUT = float(os.getenv("HTTP_TIMEOUT", "600"))

MODELS: list[dict[str, Any]] = [
    {
        "id": "opus-4.7",
        "label": "OPUS-4.7",
        "long_label": "Claude Opus 4.7",
        "vendor": "Anthropic",
        "provider": "claude",
        "context": 1_000_000,
        "description": "Flagship reasoning model. Streamed via the genuine Claude Code CLI.",
        "color": "#5fff8f",
    },
    {
        "id": "gpt-5.5",
        "label": "GPT-5.5",
        "long_label": "OpenAI GPT-5.5",
        "vendor": "OpenAI",
        "provider": "codex",
        "context": 400_000,
        "description": "OpenAI's general-purpose flagship. Streamed via OpenAI-compatible chat completions.",
        "color": "#7fbdff",
    },
]
MODEL_BY_ID = {m["id"]: m for m in MODELS}


class ChatMessage(BaseModel):
    role: str
    content: Any


class ChatRequest(BaseModel):
    chat_id: str | None = None
    model: str | None = None
    messages: list[ChatMessage]
    system: str | None = None
    temperature: float = Field(default=1.0, ge=0.0, le=2.0)
    max_tokens: int = Field(default=8192, ge=1, le=64000)
    top_p: float | None = Field(default=None, ge=0.0, le=1.0)
    stop_sequences: list[str] | None = None
    reset_session: bool = False


# ---------------------------------------------------------------------------
# Session persistence (Claude CLI: chat_id -> session_id mapping)
# ---------------------------------------------------------------------------


class SessionStore:
    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = asyncio.Lock()
        self._cache: dict[str, dict[str, Any]] = {}
        self._load()

    def _load(self) -> None:
        try:
            if self.path.is_file():
                self._cache = json.loads(self.path.read_text() or "{}")
        except Exception:
            log.exception("could not load session store at %s", self.path)
            self._cache = {}

    def _save(self) -> None:
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self._cache, indent=2))
            tmp.replace(self.path)
        except Exception:
            log.exception("could not persist session store at %s", self.path)

    async def get(self, key: str) -> dict[str, Any] | None:
        async with self._lock:
            return dict(self._cache[key]) if key in self._cache else None

    async def put(self, key: str, **fields: Any) -> None:
        async with self._lock:
            entry = self._cache.get(key, {})
            entry.update(fields)
            entry["updated_at"] = int(time.time())
            self._cache[key] = entry
            self._save()

    async def drop(self, key: str) -> None:
        async with self._lock:
            if key in self._cache:
                self._cache.pop(key)
                self._save()


store = SessionStore(SESSION_STORE_PATH)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _flatten_user_text(content: Any) -> tuple[str, bool]:
    had_images = False
    if isinstance(content, str):
        return content, had_images
    if isinstance(content, list):
        parts: list[str] = []
        for block in content:
            btype = block.get("type") if isinstance(block, dict) else None
            if btype == "text":
                parts.append(block.get("text", ""))
            elif btype == "image":
                had_images = True
        return "\n".join(p for p in parts if p), had_images
    return "", had_images


def _sse(event: dict[str, Any]) -> bytes:
    return f"data: {json.dumps(event, separators=(',', ':'), ensure_ascii=False)}\n\n".encode("utf-8")


def _sse_named(name: str, event: dict[str, Any]) -> bytes:
    return f"event: {name}\ndata: {json.dumps(event, separators=(',', ':'), ensure_ascii=False)}\n\n".encode("utf-8")


def _pick_model(req_model: str | None) -> dict[str, Any]:
    if req_model and req_model in MODEL_BY_ID:
        return MODEL_BY_ID[req_model]
    return MODELS[0]


def _session_key(chat_id: str, suffix: str = "") -> str:
    return f"{chat_id}{':' + suffix if suffix else ''}"


# ---------------------------------------------------------------------------
# Claude CLI subprocess driver (opus-4.7 path)
# ---------------------------------------------------------------------------


async def _run_claude_cli(
    prompt: str,
    session_id: str,
    is_new_session: bool,
    system_prompt: str | None,
    request: Request,
    on_session: Callable[[str], Awaitable[None]],
) -> AsyncIterator[bytes]:
    args: list[str] = [
        CLAUDE_BIN,
        "--print",
        "--output-format", "stream-json",
        "--input-format", "text",
        "--verbose",
        "--include-partial-messages",
        "--model", CLAUDE_MODEL_ALIAS,
        "--bare",
        "--permission-mode", "bypassPermissions",
    ]
    if is_new_session:
        args.extend(["--session-id", session_id])
    else:
        args.extend(["--resume", session_id])
    if system_prompt:
        args.extend(["--append-system-prompt", system_prompt])
    args.append(prompt)

    env = os.environ.copy()
    env.update({
        "ANTHROPIC_BASE_URL": ANTHROPIC_BASE,
        "ANTHROPIC_API_KEY": ANTHROPIC_KEY,
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        "HOME": str(HOME),
    })

    log.info("claude-cli session=%s new=%s prompt=%dch", session_id, is_new_session, len(prompt))

    proc = await asyncio.create_subprocess_exec(
        *args,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env=env,
        cwd="/tmp",
    )

    async def _drain_stderr() -> None:
        assert proc.stderr is not None
        try:
            while True:
                line = await proc.stderr.readline()
                if not line:
                    return
                log.warning("claude.stderr: %s", line.decode(errors="replace").rstrip())
        except Exception:
            log.exception("stderr drain failed")

    stderr_task = asyncio.create_task(_drain_stderr())

    async def _watch_disconnect() -> None:
        try:
            while proc.returncode is None:
                if await request.is_disconnected():
                    log.info("client disconnected; killing CLI session=%s", session_id)
                    with suppress(ProcessLookupError):
                        proc.send_signal(signal.SIGTERM)
                    try:
                        await asyncio.wait_for(proc.wait(), timeout=3)
                    except asyncio.TimeoutError:
                        with suppress(ProcessLookupError):
                            proc.kill()
                    return
                await asyncio.sleep(0.5)
        except Exception:
            log.exception("disconnect watcher crashed")

    watcher = asyncio.create_task(_watch_disconnect())
    captured: str | None = None
    saw_first = False
    error_emitted = False
    try:
        assert proc.stdout is not None
        while True:
            try:
                line = await asyncio.wait_for(
                    proc.stdout.readline(),
                    timeout=CLI_STARTUP_TIMEOUT if not saw_first else CLI_TOTAL_TIMEOUT,
                )
            except asyncio.TimeoutError:
                log.error("CLI timed out")
                yield _sse({"type": "error", "error": {"type": "timeout", "message": "Claude CLI timed out"}})
                error_emitted = True
                break
            if not line:
                break
            saw_first = True
            text = line.decode("utf-8", errors="replace").strip()
            if not text:
                continue
            try:
                msg = json.loads(text)
            except json.JSONDecodeError:
                log.warning("non-JSON claude line: %s", text[:200])
                continue
            mtype = msg.get("type")
            if mtype == "system" and msg.get("subtype") == "init":
                sid = msg.get("session_id")
                if sid:
                    captured = sid
                    await on_session(sid)
                continue
            if mtype == "stream_event":
                ev = msg.get("event")
                if isinstance(ev, dict):
                    yield _sse(ev)
                continue
            if mtype == "result":
                if msg.get("is_error"):
                    reason = msg.get("result") or msg.get("subtype") or "unknown"
                    yield _sse({"type": "error", "error": {"type": "cli_error", "message": str(reason)[:1000]}})
                    error_emitted = True
                else:
                    log.info(
                        "claude session=%s done in %sms cost=$%.5f",
                        captured or session_id, msg.get("duration_ms"), msg.get("total_cost_usd") or 0,
                    )
                continue
        rc = await proc.wait()
        if rc != 0 and not error_emitted:
            yield _sse({"type": "error", "error": {"type": "cli_exit", "message": f"Claude CLI exited rc={rc}"}})
    finally:
        watcher.cancel()
        with suppress(asyncio.CancelledError):
            await watcher
        stderr_task.cancel()
        with suppress(asyncio.CancelledError):
            await stderr_task
        if proc.returncode is None:
            with suppress(ProcessLookupError):
                proc.kill()
            with suppress(Exception):
                await proc.wait()


# ---------------------------------------------------------------------------
# OpenAI HTTP driver (gpt-5.5 path)
# ---------------------------------------------------------------------------


async def _run_openai_http(
    messages: list[dict[str, Any]],
    system_prompt: str | None,
    model_id: str,
    temperature: float,
    max_tokens: int,
    request: Request,
) -> AsyncIterator[bytes]:
    payload: dict[str, Any] = {
        "model": model_id,
        "messages": ([{"role": "system", "content": system_prompt}] if system_prompt else [])
                   + [{"role": m["role"], "content": m["content"]} for m in messages],
        "stream": True,
        "temperature": temperature,
        "max_tokens": max_tokens,
    }
    headers = {
        "Authorization": f"Bearer {OPENAI_KEY}",
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
    }
    url = f"{OPENAI_BASE}/v1/chat/completions"

    yield _sse({
        "type": "message_start",
        "message": {
            "id": "msg_" + uuid.uuid4().hex[:24],
            "type": "message",
            "role": "assistant",
            "model": model_id,
            "content": [],
            "stop_reason": None,
        },
    })
    yield _sse({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})

    finish_reason: str | None = None
    async with httpx.AsyncClient(timeout=httpx.Timeout(HTTP_TIMEOUT, connect=30)) as client:
        try:
            async with client.stream("POST", url, json=payload, headers=headers) as resp:
                if resp.status_code >= 400:
                    body = await resp.aread()
                    yield _sse({
                        "type": "error",
                        "error": {
                            "type": f"upstream_{resp.status_code}",
                            "message": body.decode("utf-8", errors="replace")[:1000],
                        },
                    })
                    return
                async for raw_line in resp.aiter_lines():
                    if await request.is_disconnected():
                        return
                    if not raw_line:
                        continue
                    if not raw_line.startswith("data:"):
                        continue
                    data = raw_line[5:].strip()
                    if not data or data == "[DONE]":
                        continue
                    try:
                        chunk = json.loads(data)
                    except json.JSONDecodeError:
                        continue
                    choices = chunk.get("choices") or []
                    if not choices:
                        continue
                    choice = choices[0]
                    delta = choice.get("delta") or {}
                    text_piece = delta.get("content")
                    if isinstance(text_piece, str) and text_piece:
                        yield _sse({
                            "type": "content_block_delta",
                            "index": 0,
                            "delta": {"type": "text_delta", "text": text_piece},
                        })
                    fr = choice.get("finish_reason")
                    if fr:
                        finish_reason = fr
        except httpx.RequestError as exc:
            yield _sse({"type": "error", "error": {"type": "transport", "message": str(exc)}})
            return

    yield _sse({"type": "content_block_stop", "index": 0})
    yield _sse({"type": "message_delta", "delta": {"stop_reason": finish_reason or "end_turn"}})
    yield _sse({"type": "message_stop"})


# ---------------------------------------------------------------------------
# FastAPI app
# ---------------------------------------------------------------------------


app = FastAPI(title="OpenModel", version="0.1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/api/health")
async def health() -> dict[str, Any]:
    return {
        "ok": True,
        "ts": int(time.time()),
        "version": app.version,
        "providers": {
            "claude": {"upstream": ANTHROPIC_BASE, "model": CLAUDE_MODEL_ALIAS},
            "codex":  {"upstream": OPENAI_BASE,  "model": OPENAI_MODEL_ID},
        },
    }


@app.get("/api/models")
async def list_models() -> dict[str, Any]:
    return {"models": MODELS}


@app.post("/api/session/reset")
async def reset_session(payload: dict[str, Any]) -> dict[str, Any]:
    chat_id = (payload or {}).get("chat_id")
    if not chat_id:
        raise HTTPException(status_code=400, detail="chat_id required")
    await store.drop(_session_key(chat_id, "claude"))
    return {"ok": True, "chat_id": chat_id}


@app.post("/api/chat")
async def chat(req: ChatRequest, request: Request) -> StreamingResponse:
    if not req.messages:
        raise HTTPException(status_code=400, detail="messages cannot be empty")
    last = req.messages[-1]
    if last.role != "user":
        raise HTTPException(status_code=400, detail="last message must be from the user")

    prompt_text, had_images = _flatten_user_text(last.content)
    if not prompt_text.strip():
        raise HTTPException(status_code=400, detail="user message has no text content")
    if had_images:
        log.warning("image attachments are not yet supported; ignored")

    chosen = _pick_model(req.model)
    chat_id = req.chat_id or f"anon-{uuid.uuid4().hex[:8]}"

    if chosen["provider"] == "claude":
        return _stream_claude(chat_id, prompt_text, req, chosen, request)
    if chosen["provider"] == "codex":
        return _stream_codex(chat_id, prompt_text, req, chosen, request)
    raise HTTPException(status_code=400, detail=f"unsupported provider: {chosen['provider']}")


def _stream_claude(
    chat_id: str, prompt_text: str, req: ChatRequest, model: dict[str, Any], request: Request,
) -> StreamingResponse:
    user_msg_count = sum(1 for m in req.messages if m.role == "user")
    skey = _session_key(chat_id, "claude")

    async def _build() -> AsyncIterator[bytes]:
        stored = await store.get(skey)
        is_new = True
        session_id: str
        if req.reset_session or stored is None:
            session_id = str(uuid.uuid4())
        else:
            expected = stored.get("user_msg_count", 0) + 1
            if user_msg_count == expected:
                session_id = stored["session_id"]
                is_new = False
            else:
                log.info("divergent history for chat=%s -> fresh session", chat_id)
                session_id = str(uuid.uuid4())

        async def _on_session(actual: str) -> None:
            await store.put(skey, session_id=actual, user_msg_count=user_msg_count)

        yield _sse_named("session", {
            "type": "session", "chat_id": chat_id, "session_id": session_id, "model": model["id"],
        })
        async for piece in _run_claude_cli(
            prompt=prompt_text,
            session_id=session_id,
            is_new_session=is_new,
            system_prompt=req.system,
            request=request,
            on_session=_on_session,
        ):
            yield piece

    return _stream_response(_build())


def _stream_codex(
    chat_id: str, prompt_text: str, req: ChatRequest, model: dict[str, Any], request: Request,
) -> StreamingResponse:
    history = [m.model_dump() for m in req.messages]
    norm: list[dict[str, Any]] = []
    for m in history:
        c = m["content"]
        if isinstance(c, list):
            txt_parts = [b.get("text", "") for b in c if isinstance(b, dict) and b.get("type") == "text"]
            c = "\n".join(p for p in txt_parts if p)
        norm.append({"role": m["role"], "content": c})

    async def _build() -> AsyncIterator[bytes]:
        yield _sse_named("session", {
            "type": "session", "chat_id": chat_id, "session_id": f"codex-{chat_id[:6]}", "model": model["id"],
        })
        async for piece in _run_openai_http(
            messages=norm,
            system_prompt=req.system,
            model_id=OPENAI_MODEL_ID if model["id"] == "gpt-5.5" else model["id"],
            temperature=req.temperature,
            max_tokens=req.max_tokens,
            request=request,
        ):
            yield piece

    return _stream_response(_build())


def _stream_response(gen: AsyncIterator[bytes]) -> StreamingResponse:
    return StreamingResponse(
        gen,
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
        },
    )


# ---------------------------------------------------------------------------
# Admin: keys management
# ---------------------------------------------------------------------------


def _require_admin(token: str | None) -> None:
    """If ADMIN_TOKEN is set, require it. If empty, allow (local trust)."""
    if not ADMIN_TOKEN:
        return
    if (token or "") != ADMIN_TOKEN:
        raise HTTPException(status_code=401, detail="invalid admin token")


def _keys_path(provider: str) -> Path:
    if provider == "claude":
        return KEYS_DIR_CLAUDE / "keys.txt"
    if provider == "codex":
        return KEYS_DIR_CODEX / "keys.txt"
    raise HTTPException(status_code=404, detail=f"unknown provider: {provider}")


def _state_path(provider: str) -> Path:
    if provider == "claude":
        return KEYS_DIR_CLAUDE / "state.json"
    if provider == "codex":
        return KEYS_DIR_CODEX / "state.json"
    raise HTTPException(status_code=404, detail=f"unknown provider: {provider}")


def _summarize_keys(text: str) -> list[dict[str, Any]]:
    items = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if len(line) <= 12:
            fp = line[:2] + "..."
        else:
            fp = f"{line[:6]}...{line[-4:]}"
        items.append({"fingerprint": fp, "length": len(line)})
    return items


@app.get("/api/admin/keys/{provider}")
async def get_keys(provider: str, x_admin_token: str | None = Header(default=None)) -> dict[str, Any]:
    _require_admin(x_admin_token)
    path = _keys_path(provider)
    state_path = _state_path(provider)
    text = path.read_text() if path.is_file() else ""
    keys = _summarize_keys(text)
    active_index = 0
    try:
        if state_path.is_file():
            active_index = int(json.loads(state_path.read_text()).get("activeIndex", 0))
    except Exception:
        active_index = 0
    return {
        "provider": provider,
        "count": len(keys),
        "active_index": active_index,
        "keys": keys,
    }


@app.put("/api/admin/keys/{provider}")
async def put_keys(
    provider: str,
    payload: dict[str, Any],
    x_admin_token: str | None = Header(default=None),
) -> dict[str, Any]:
    _require_admin(x_admin_token)
    path = _keys_path(provider)
    raw = payload.get("keys")
    if isinstance(raw, list):
        lines = [str(x).strip() for x in raw if str(x).strip()]
    elif isinstance(raw, str):
        lines = [line.strip() for line in raw.splitlines()
                 if line.strip() and not line.strip().startswith("#")]
    else:
        raise HTTPException(status_code=400, detail="`keys` must be a list or string")
    if not lines:
        raise HTTPException(status_code=400, detail="at least one key required")

    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text("\n".join(lines) + "\n")
    try:
        os.chmod(tmp, 0o600)
    except Exception:
        pass
    tmp.replace(path)
    log.info("updated %s keys file with %d keys", provider, len(lines))
    try:
        state = _state_path(provider)
        state.write_text(json.dumps({"activeIndex": 0}, indent=2))
    except Exception:
        log.exception("could not reset rotation state for %s", provider)
    return {"ok": True, "provider": provider, "count": len(lines)}


@app.post("/api/admin/keys/{provider}/rotate")
async def rotate_now(
    provider: str,
    x_admin_token: str | None = Header(default=None),
) -> dict[str, Any]:
    """Advance the active key index by 1, wrapping around."""
    _require_admin(x_admin_token)
    path = _keys_path(provider)
    state_path = _state_path(provider)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="keys file does not exist")
    n = sum(1 for line in path.read_text().splitlines()
            if line.strip() and not line.strip().startswith("#"))
    if n == 0:
        raise HTTPException(status_code=400, detail="no keys to rotate")
    try:
        active = int(json.loads(state_path.read_text()).get("activeIndex", 0)) if state_path.is_file() else 0
    except Exception:
        active = 0
    new_index = (active + 1) % n
    state_path.write_text(json.dumps({"activeIndex": new_index}, indent=2))
    log.info("manual rotation %s: %d -> %d", provider, active, new_index)
    return {"ok": True, "provider": provider, "active_index": new_index, "count": n}


@app.exception_handler(Exception)
async def _on_error(_: Request, exc: Exception) -> JSONResponse:
    log.exception("unhandled error")
    return JSONResponse(status_code=500, content={"error": str(exc)})


if FRONTEND_DIR.exists():
    app.mount("/assets", StaticFiles(directory=FRONTEND_DIR / "assets"), name="assets")

    @app.get("/")
    async def root() -> FileResponse:
        return FileResponse(FRONTEND_DIR / "index.html")

    @app.get("/{path:path}")
    async def spa(path: str) -> FileResponse:
        target = FRONTEND_DIR / path
        if target.is_file():
            return FileResponse(target)
        return FileResponse(FRONTEND_DIR / "index.html")
else:
    @app.get("/")
    async def missing_frontend() -> dict[str, str]:
        return {"error": "frontend not bundled"}


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        "main:app",
        host="0.0.0.0",
        port=int(os.getenv("PORT", "9090")),
        log_level=os.getenv("LOG_LEVEL", "info").lower(),
    )
