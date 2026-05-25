/* OpenModel — frontend logic.
 *
 * Two-model chat console (Claude Opus 4.7 / GPT-5.5) with localStorage-backed
 * conversations, smooth typewriter rendering of streamed deltas, and an in-UI
 * keys manager that talks to /api/admin/keys/{provider}.
 */
(() => {
  "use strict";

  const STORAGE = {
    chats: "om.chats",
    active: "om.activeChatId",
    settings: "om.settings",
    theme: "om.theme",
    model: "om.model",
  };

  const DEFAULT_SETTINGS = {
    system: "",
    temperature: 1.0,
    maxTokens: 8192,
    enterSends: true,
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  const state = {
    chats: loadJSON(STORAGE.chats, []),
    activeId: loadString(STORAGE.active, null),
    settings: { ...DEFAULT_SETTINGS, ...loadJSON(STORAGE.settings, {}) },
    attachments: [],
    abort: null,
    streaming: false,
    models: [],
    activeModel: loadString(STORAGE.model, "opus-4.7"),
  };

  // ---------- helpers ----------
  function loadJSON(key, fallback) {
    try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; }
    catch { return fallback; }
  }
  function saveJSON(key, v) { localStorage.setItem(key, JSON.stringify(v)); }
  function loadString(key, fallback) { return localStorage.getItem(key) || fallback; }
  function uid() { return Math.random().toString(36).slice(2, 10) + Date.now().toString(36); }
  function toast(text, ms = 2200) {
    const t = $("#toast");
    if (!t) return;
    t.textContent = text;
    t.classList.add("show");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove("show"), ms);
  }

  // ---------- theme ----------
  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem(STORAGE.theme, theme);
    const moon = $("#iconMoon"); const sun = $("#iconSun");
    if (moon) moon.style.display = theme === "dark" ? "" : "none";
    if (sun)  sun.style.display  = theme === "dark" ? "none" : "";
    const dh = document.getElementById("hljs-dark");
    const lh = document.getElementById("hljs-light");
    if (dh) dh.disabled = theme !== "dark";
    if (lh) lh.disabled = theme === "dark";
  }
  function toggleTheme() {
    applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
  }

  // ---------- models ----------
  function getActiveModelDef() {
    return state.models.find((m) => m.id === state.activeModel) || state.models[0] || null;
  }

  function applyActiveModel() {
    const def = getActiveModelDef();
    if (!def) return;
    document.documentElement.dataset.model = def.id;
    localStorage.setItem(STORAGE.model, def.id);
    const lbl = $("#modelLabel"); if (lbl) lbl.textContent = def.label;
    $$("#modelMenu li").forEach((li) => {
      li.setAttribute("aria-selected", li.dataset.id === def.id ? "true" : "false");
    });
  }

  function formatCtx(n) {
    if (n >= 1_000_000) return (n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0).replace(/\.0$/, "") + "M";
    if (n >= 1000) return (n / 1000).toFixed(0) + "K";
    return String(n);
  }

  function renderModelMenu() {
    const menu = $("#modelMenu");
    if (!menu) return;
    menu.innerHTML = "";
    for (const m of state.models) {
      const li = document.createElement("li");
      li.dataset.id = m.id;
      li.setAttribute("role", "option");
      li.innerHTML = `
        <span class="opt-dot" style="--c:${m.color || 'var(--accent)'}"></span>
        <span class="opt-meta">
          <span class="opt-label">${m.label}</span>
          <span class="opt-desc">${m.vendor} · ${formatCtx(m.context)} context</span>
        </span>
        <svg class="opt-check" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>
      `;
      li.addEventListener("click", () => {
        state.activeModel = m.id;
        applyActiveModel();
        closeModelMenu();
        toast(`Switched to ${m.label}`);
      });
      menu.appendChild(li);
    }
  }

  function openModelMenu() {
    const m = $("#modelMenu"); if (!m) return;
    m.hidden = false;
    $("#modelPickBtn").setAttribute("aria-expanded", "true");
  }
  function closeModelMenu() {
    const m = $("#modelMenu"); if (!m) return;
    m.hidden = true;
    $("#modelPickBtn").setAttribute("aria-expanded", "false");
  }
  function toggleModelMenu() {
    const m = $("#modelMenu"); if (!m) return;
    if (m.hidden) openModelMenu(); else closeModelMenu();
  }

  async function loadModels() {
    try {
      const r = await fetch("/api/models");
      const data = await r.json();
      state.models = data.models || [];
    } catch {
      state.models = [
        { id: "opus-4.7", label: "OPUS-4.7", vendor: "Anthropic", provider: "claude", context: 1_000_000, color: "#c9853f" },
        { id: "gpt-5.5",  label: "GPT-5.5",  vendor: "OpenAI",    provider: "codex",  context: 400_000,   color: "#19c37d" },
      ];
    }
    if (!state.models.find((m) => m.id === state.activeModel)) {
      state.activeModel = state.models[0]?.id || "opus-4.7";
    }
    renderModelMenu();
    applyActiveModel();
  }

  // ---------- chats ----------
  function activeChat() { return state.chats.find((c) => c.id === state.activeId) || null; }

  function newChat(activate = true) {
    const chat = {
      id: uid(),
      title: "New chat",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
      model: state.activeModel,
    };
    state.chats.unshift(chat);
    if (activate) {
      state.activeId = chat.id;
      localStorage.setItem(STORAGE.active, chat.id);
    }
    saveChats();
    renderSidebar();
    renderMessages();
    focusInput();
    return chat;
  }
  function saveChats() { saveJSON(STORAGE.chats, state.chats); }
  function deleteChat(id) {
    state.chats = state.chats.filter((c) => c.id !== id);
    if (state.activeId === id) {
      state.activeId = state.chats[0]?.id || null;
      localStorage.setItem(STORAGE.active, state.activeId || "");
    }
    saveChats();
    renderSidebar();
    renderMessages();
    fetch("/api/session/reset", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: id }),
    }).catch(() => {});
  }
  function selectChat(id) {
    state.activeId = id;
    localStorage.setItem(STORAGE.active, id);
    renderSidebar();
    renderMessages();
    focusInput();
  }
  function titleFromContent(text) {
    const flat = text.replace(/\s+/g, " ").trim();
    return flat.length > 60 ? flat.slice(0, 57) + "…" : flat || "New chat";
  }

  // ---------- rendering ----------
  function renderSidebar() {
    const list = $("#chatList");
    if (!list) return;
    const q = ($("#searchInput")?.value || "").trim().toLowerCase();
    const visible = state.chats.filter((c) => {
      if (!q) return true;
      if (c.title.toLowerCase().includes(q)) return true;
      return c.messages.some((m) => {
        const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
        return text.toLowerCase().includes(q);
      });
    });
    list.innerHTML = "";
    for (const c of visible) {
      const el = document.createElement("button");
      el.className = "chat-item" + (c.id === state.activeId ? " active" : "");
      el.dataset.id = c.id;
      el.innerHTML = `<span class="title"></span><span class="del" title="Delete">×</span>`;
      el.querySelector(".title").textContent = c.title;
      el.addEventListener("click", (e) => {
        if (e.target.classList.contains("del")) return;
        selectChat(c.id);
      });
      el.querySelector(".del").addEventListener("click", (e) => {
        e.stopPropagation();
        if (confirm("Delete this conversation?")) deleteChat(c.id);
      });
      list.appendChild(el);
    }
    if (!visible.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = q ? "No matches" : "No chats yet";
      list.appendChild(empty);
    }
  }

  function renderMessages() {
    const root = $("#messages");
    if (!root) return;
    const chat = activeChat();
    root.innerHTML = "";
    if (!chat || chat.messages.length === 0) {
      root.appendChild(welcomeNode());
      return;
    }
    for (const m of chat.messages) root.appendChild(renderMessage(m));
    scrollToBottom();
  }

  function welcomeNode() {
    const tmpl = document.createElement("div");
    tmpl.innerHTML = `
      <div class="welcome">
        <div class="brand-hero" aria-hidden="true">
          <h1 class="wordmark">
            <span class="wordmark-open">OPEN</span><span class="wordmark-model">MODEL</span>
          </h1>
          <p class="wordmark-sub">
            <span class="wordmark-engine">OPUS&nbsp;4.7</span>
            <span class="wordmark-divider">·</span>
            <span class="wordmark-engine">GPT&nbsp;5.5</span>
          </p>
        </div>
        <h2 class="welcome-title">What can I help with?</h2>
        <div class="suggestions">
          <button class="chip">Explain a concept in simple terms</button>
          <button class="chip">Draft a polite email reply</button>
          <button class="chip">Review my code for bugs</button>
          <button class="chip">Brainstorm ideas for a project</button>
        </div>
      </div>
    `;
    tmpl.querySelectorAll(".chip").forEach((c) => {
      c.addEventListener("click", () => {
        $("#input").value = c.textContent;
        autosize();
        focusInput();
      });
    });
    return tmpl.firstElementChild;
  }

  function renderMessage(m) {
    const el = document.createElement("div");
    el.className = "msg " + (m.role === "user" ? "user" : m.role === "error" ? "error" : "assistant");
    el.dataset.id = m.id;

    const body = document.createElement("div");
    body.className = "body";

    if (m.role !== "user") {
      const role = document.createElement("div");
      role.className = "role";
      const label = document.createElement("span");
      label.className = "role-label";
      label.textContent = m.role === "error" ? "Error" : (m.modelLabel || "Assistant");
      role.appendChild(label);

      if (m.role !== "error") {
        const actions = document.createElement("span");
        actions.className = "actions";
        const copyBtn = document.createElement("button");
        copyBtn.textContent = "Copy";
        copyBtn.onclick = () => copyToClipboard(extractText(m.content));
        actions.appendChild(copyBtn);
        const regenBtn = document.createElement("button");
        regenBtn.textContent = "Regenerate";
        regenBtn.onclick = () => regenerate(m.id);
        actions.appendChild(regenBtn);
        role.appendChild(actions);
      }
      body.appendChild(role);
    }

    const content = document.createElement("div");
    content.className = "content";
    renderContentInto(content, m.content, m.role);
    body.appendChild(content);

    if (m.role === "user") {
      const actions = document.createElement("div");
      actions.className = "actions";
      const copyBtn = document.createElement("button");
      copyBtn.textContent = "Copy";
      copyBtn.onclick = () => copyToClipboard(extractText(m.content));
      actions.appendChild(copyBtn);
      const editBtn = document.createElement("button");
      editBtn.textContent = "Edit";
      editBtn.onclick = () => editAndResend(m.id);
      actions.appendChild(editBtn);
      body.appendChild(actions);
    }

    el.appendChild(body);
    return el;
  }

  function extractText(content) {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content.map((b) => (b.type === "text" ? b.text : "")).join("");
    }
    return "";
  }

  function renderContentInto(node, content, role) {
    node.innerHTML = "";
    if (typeof content === "string") {
      node.innerHTML = renderMarkdown(content, role);
      enhanceCodeBlocks(node);
      return;
    }
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block.type === "text") {
          const div = document.createElement("div");
          div.innerHTML = renderMarkdown(block.text || "", role);
          enhanceCodeBlocks(div);
          node.appendChild(div);
        } else if (block.type === "image" && block.source) {
          const src = block.source.data
            ? `data:${block.source.media_type};base64,${block.source.data}`
            : block.source.url;
          if (src) {
            const img = document.createElement("img");
            img.src = src;
            img.style.maxHeight = "260px";
            img.style.marginTop = "6px";
            img.style.borderRadius = "8px";
            node.appendChild(img);
          }
        }
      }
    }
  }

  function renderMarkdown(text, role) {
    if (role === "user" || !window.marked || !window.DOMPurify) {
      const div = document.createElement("div");
      div.textContent = text;
      return div.innerHTML;
    }
    try {
      const html = marked.parse(text, {
        breaks: true,
        gfm: true,
        highlight: (code, lang) => {
          if (window.hljs && lang && hljs.getLanguage(lang)) {
            try { return hljs.highlight(code, { language: lang }).value; } catch {}
          }
          return window.hljs ? hljs.highlightAuto(code).value : code;
        },
      });
      return DOMPurify.sanitize(html, { ADD_ATTR: ["target"] });
    } catch {
      const div = document.createElement("div");
      div.textContent = text;
      return div.innerHTML;
    }
  }

  function enhanceCodeBlocks(root) {
    root.querySelectorAll("pre > code").forEach((code) => {
      const pre = code.parentElement;
      if (pre.dataset.enhanced) return;
      pre.dataset.enhanced = "1";
      let lang = "";
      const m = (code.className || "").match(/language-(\S+)/);
      if (m) lang = m[1];
      const head = document.createElement("div");
      head.className = "code-head";
      head.innerHTML = `<span>${lang || "code"}</span>`;
      const btn = document.createElement("button");
      btn.className = "copy";
      btn.textContent = "Copy";
      btn.onclick = () => {
        copyToClipboard(code.textContent);
        btn.textContent = "Copied";
        setTimeout(() => (btn.textContent = "Copy"), 1400);
      };
      head.appendChild(btn);
      pre.insertBefore(head, code);
      if (window.hljs && !code.dataset.highlighted) {
        try { hljs.highlightElement(code); } catch {}
      }
    });
  }

  function scrollToBottom(force = false) {
    const root = $("#messages");
    if (!root) return;
    const nearBottom = root.scrollHeight - root.scrollTop - root.clientHeight < 200;
    if (force || nearBottom) root.scrollTop = root.scrollHeight;
  }

  // ---------- sending ----------
  function buildContextMessages(chat) {
    return chat.messages
      .filter((m) => m.role === "user" || m.role === "assistant")
      .map((m) => ({ role: m.role, content: m.content }));
  }

  async function send() {
    if (state.streaming) { abortStream(); return; }
    const input = $("#input");
    const text = input.value.trim();
    if (!text && state.attachments.length === 0) return;

    let chat = activeChat();
    if (!chat) chat = newChat(true);

    const userContent = buildUserContent(text);
    chat.messages.push({ id: uid(), role: "user", content: userContent, ts: Date.now() });
    if (chat.title === "New chat") chat.title = titleFromContent(text || "Image");
    chat.updatedAt = Date.now();
    state.attachments = [];
    renderAttachments();
    input.value = "";
    autosize();
    saveChats();
    renderSidebar();
    renderMessages();

    await streamCompletion(chat);
  }

  function buildUserContent(text) {
    if (state.attachments.length === 0) return text;
    const blocks = [];
    for (const a of state.attachments) {
      blocks.push({ type: "image", source: { type: "base64", media_type: a.type, data: a.data } });
    }
    if (text) blocks.push({ type: "text", text });
    return blocks;
  }

  async function streamCompletion(chat) {
    const messages = buildContextMessages(chat);
    const modelDef = getActiveModelDef();
    const modelId = modelDef ? modelDef.id : state.activeModel;
    const modelLabel = modelDef ? modelDef.label : modelId;

    const assistant = { id: uid(), role: "assistant", content: "", ts: Date.now(), modelLabel };
    chat.messages.push(assistant);
    renderMessages();

    const payload = {
      chat_id: chat.id,
      model: modelId,
      messages,
      system: state.settings.system || undefined,
      temperature: state.settings.temperature,
      max_tokens: state.settings.maxTokens,
    };

    state.streaming = true;
    state.abort = new AbortController();
    toggleSendIcon(true);

    const node = messageContentNode(assistant.id);
    let acc = "";
    let textNode = null;
    let cursorEl = null;
    let thinkingEl = null;

    // Stream as plain text (fast). On finish, swap to rendered markdown.
    if (node) {
      node.innerHTML = "";
      const wrap = document.createElement("span");
      wrap.className = "stream-text";
      textNode = document.createTextNode("");
      wrap.appendChild(textNode);
      cursorEl = document.createElement("span");
      cursorEl.className = "cursor";
      thinkingEl = document.createElement("span");
      thinkingEl.className = "thinking";
      thinkingEl.innerHTML = '<i></i><i></i><i></i>';
      node.appendChild(wrap);
      node.appendChild(thinkingEl);
    }

    let scrollPending = false;
    const scheduleScroll = () => {
      if (scrollPending) return;
      scrollPending = true;
      requestAnimationFrame(() => {
        scrollPending = false;
        scrollToBottom();
      });
    };

    const feedDelta = (text) => {
      if (!text) return;
      if (thinkingEl && thinkingEl.parentNode) {
        thinkingEl.remove();
        thinkingEl = null;
        if (node && cursorEl) node.appendChild(cursorEl);
      }
      acc += text;
      assistant.content = acc;
      if (textNode) {
        textNode.data += text;
        scheduleScroll();
      }
    };

    const finalize = (suffix) => {
      if (suffix) acc += suffix;
      assistant.content = acc;
      if (node) {
        node.innerHTML = renderMarkdown(acc, "assistant");
        enhanceCodeBlocks(node);
        scrollToBottom();
      }
    };

    try {
      const resp = await fetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: state.abort.signal,
      });
      if (!resp.ok) {
        const txt = await resp.text();
        throw new Error(`HTTP ${resp.status}: ${txt.slice(0, 240)}`);
      }
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const event = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const handled = handleSSEEvent(event);
          if (handled.delta) feedDelta(handled.delta);
          if (handled.error) throw new Error(handled.error);
        }
      }
      finalize();
    } catch (err) {
      if (err.name === "AbortError") {
        finalize(acc ? "\n\n_— stopped by user_" : "_— stopped by user_");
      } else {
        console.error("[stream] failed:", err);
        chat.messages = chat.messages.filter((m) => m.id !== assistant.id);
        chat.messages.push({ id: uid(), role: "error", content: String(err.message || err), ts: Date.now() });
        toast("Request failed");
        renderMessages();
      }
    } finally {
      state.streaming = false;
      state.abort = null;
      toggleSendIcon(false);
      chat.updatedAt = Date.now();
      saveChats();
      renderSidebar();
    }
  }

  function messageContentNode(id) {
    const el = document.querySelector(`.msg[data-id="${id}"] .content`);
    return el || null;
  }

  function handleSSEEvent(raw) {
    const out = { delta: "", error: null };
    const lines = raw.split("\n");
    const dataLines = [];
    for (const line of lines) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) return out;
    const data = dataLines.join("\n");
    if (!data || data === "[DONE]") return out;
    try {
      const obj = JSON.parse(data);
      if (obj.type === "content_block_delta" && obj.delta && obj.delta.type === "text_delta" && typeof obj.delta.text === "string") {
        out.delta = obj.delta.text;
      } else if (obj.type === "error") {
        const m = obj.error && (obj.error.message || obj.error.type);
        out.error = m ? `Upstream error: ${m}` : "Upstream error";
      }
    } catch { /* ignore */ }
    return out;
  }

  function abortStream() { if (state.abort) state.abort.abort(); }

  function toggleSendIcon(streaming) {
    const btn = $("#sendBtn");
    if (!btn) return;
    btn.classList.toggle("stopping", streaming);
    $("#iconSend").style.display = streaming ? "none" : "";
    $("#iconStop").style.display = streaming ? "" : "none";
    btn.title = streaming ? "Stop — Esc" : "Send — Enter";
  }

  // ---------- editing ----------
  function editAndResend(messageId) {
    const chat = activeChat();
    if (!chat) return;
    const idx = chat.messages.findIndex((m) => m.id === messageId);
    if (idx < 0) return;
    const m = chat.messages[idx];
    const text = extractText(m.content);
    chat.messages = chat.messages.slice(0, idx);
    saveChats();
    renderMessages();
    $("#input").value = text;
    autosize();
    focusInput();
  }
  function regenerate(assistantId) {
    const chat = activeChat();
    if (!chat) return;
    const idx = chat.messages.findIndex((m) => m.id === assistantId);
    if (idx < 0) return;
    chat.messages = chat.messages.slice(0, idx);
    saveChats();
    renderMessages();
    streamCompletion(chat);
  }

  // ---------- attachments ----------
  function renderAttachments() {
    const wrap = $("#attachments");
    if (!wrap) return;
    wrap.innerHTML = "";
    state.attachments.forEach((a, i) => {
      const el = document.createElement("div");
      el.className = "attachment";
      el.innerHTML = `<img src="data:${a.type};base64,${a.data}"><button class="rm" title="Remove">×</button>`;
      el.querySelector(".rm").onclick = () => { state.attachments.splice(i, 1); renderAttachments(); };
      wrap.appendChild(el);
    });
  }
  async function addFiles(files) {
    for (const f of files) {
      if (!f.type.startsWith("image/")) { toast(`${f.name}: only images supported`); continue; }
      const data = await fileToBase64(f);
      state.attachments.push({ name: f.name, type: f.type, data });
    }
    renderAttachments();
  }
  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(",", 2)[1]);
      r.onerror = reject;
      r.readAsDataURL(file);
    });
  }

  // ---------- exporting ----------
  function exportChatMD() {
    const chat = activeChat();
    if (!chat || !chat.messages.length) { toast("Nothing to export"); return; }
    const lines = [`# ${chat.title}`, "", `_Exported ${new Date(chat.updatedAt).toISOString()}_`, ""];
    for (const m of chat.messages) {
      const role = m.role === "user" ? "User" :
                   m.role === "assistant" ? (m.modelLabel || "Assistant") :
                   "Error";
      lines.push(`## ${role}`, "", extractText(m.content), "");
    }
    download(`${chat.title.replace(/[^\w-]+/g, "_")}.md`, lines.join("\n"), "text/markdown");
  }
  function exportAll() {
    const blob = JSON.stringify({ exportedAt: new Date().toISOString(), chats: state.chats }, null, 2);
    download(`openmodel-export-${Date.now()}.json`, blob, "application/json");
  }
  function importAll(file) {
    const r = new FileReader();
    r.onload = () => {
      try {
        const obj = JSON.parse(String(r.result));
        const incoming = Array.isArray(obj.chats) ? obj.chats : Array.isArray(obj) ? obj : [];
        if (!incoming.length) throw new Error("No chats found");
        const ids = new Set(state.chats.map((c) => c.id));
        for (const c of incoming) if (!ids.has(c.id)) state.chats.unshift(c);
        saveChats();
        renderSidebar();
        toast(`Imported ${incoming.length} chats`);
      } catch (e) { toast(`Import failed: ${e.message}`); }
    };
    r.readAsText(file);
  }
  function download(filename, body, mime) {
    const blob = new Blob([body], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = filename; a.click();
    URL.revokeObjectURL(url);
  }
  async function copyToClipboard(text) {
    try { await navigator.clipboard.writeText(text); toast("Copied"); }
    catch { toast("Copy failed"); }
  }

  // ---------- composer ----------
  function autosize() {
    const ta = $("#input");
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = Math.min(ta.scrollHeight, 240) + "px";
  }
  function focusInput() { setTimeout(() => $("#input")?.focus(), 0); }

  // ---------- settings tabs ----------
  let activeKeysProvider = "claude";
  function setSettingsTab(name) {
    $$("#settingsTabs .modal-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
    $$(".tab-panel").forEach((p) => { p.hidden = p.dataset.tab !== name; });
    if (name === "keys") loadProviderKeys(activeKeysProvider);
  }

  function setProviderTab(provider) {
    activeKeysProvider = provider;
    $$("#providerTabs .provider-tab").forEach((b) => b.classList.toggle("active", b.dataset.provider === provider));
    loadProviderKeys(provider);
  }

  async function loadProviderKeys(provider) {
    const hint = $("#keysHint");
    const list = $("#keyList");
    if (!hint || !list) return;
    hint.textContent = `Loading ${provider}…`;
    list.innerHTML = "";
    try {
      const r = await fetch(`/api/admin/keys/${provider}`);
      if (!r.ok) { hint.textContent = `Error ${r.status}: ${await r.text()}`; return; }
      const data = await r.json();
      hint.innerHTML = `<strong>${data.count}</strong> key(s) loaded · active index <strong>${data.active_index}</strong>`;
      data.keys.forEach((k, i) => {
        const li = document.createElement("li");
        if (i === data.active_index) li.classList.add("active");
        li.innerHTML = `<span class="badge">${i === data.active_index ? "active" : `#${i + 1}`}</span><span>${k.fingerprint}</span><span style="margin-left:auto;color:var(--text-mute);">${k.length}ch</span>`;
        list.appendChild(li);
      });
      if (!data.keys.length) {
        list.innerHTML = `<li><span style="color:var(--text-mute)">No keys configured.</span></li>`;
      }
    } catch (e) {
      hint.textContent = `Failed: ${e.message}`;
    }
  }

  async function saveProviderKeys() {
    const text = $("#keysTextarea").value.trim();
    if (!text) { toast("Paste at least one key"); return; }
    const provider = activeKeysProvider;
    try {
      const r = await fetch(`/api/admin/keys/${provider}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ keys: text }),
      });
      const data = await r.json();
      if (!r.ok) { toast(`Save failed: ${data.detail || r.status}`); return; }
      toast(`Saved ${data.count} key(s) for ${provider}`);
      $("#keysTextarea").value = "";
      loadProviderKeys(provider);
    } catch (e) {
      toast(`Save failed: ${e.message}`);
    }
  }

  async function rotateNow() {
    const provider = activeKeysProvider;
    try {
      const r = await fetch(`/api/admin/keys/${provider}/rotate`, { method: "POST" });
      const data = await r.json();
      if (!r.ok) { toast(`Rotate failed: ${data.detail || r.status}`); return; }
      toast(`Rotated → index ${data.active_index}`);
      loadProviderKeys(provider);
    } catch (e) {
      toast(`Rotate failed: ${e.message}`);
    }
  }

  function openSettings() {
    $("#setSystem").value = state.settings.system;
    $("#setTemp").value = String(state.settings.temperature);
    $("#setTempVal").textContent = Number(state.settings.temperature).toFixed(2);
    $("#setMax").value = String(state.settings.maxTokens);
    $("#setMaxVal").textContent = String(state.settings.maxTokens);
    $("#setEnterSends").checked = !!state.settings.enterSends;
    setSettingsTab("chat");
    $("#settingsModal").showModal();
  }
  function applySettingsFromForm() {
    state.settings.system = $("#setSystem").value.trim();
    state.settings.temperature = Number($("#setTemp").value);
    state.settings.maxTokens = Number($("#setMax").value);
    state.settings.enterSends = $("#setEnterSends").checked;
    saveJSON(STORAGE.settings, state.settings);
  }

  // ---------- health ----------
  async function checkHealth() {
    const dot = $("#healthDot");
    if (!dot) return;
    try {
      const r = await fetch("/api/health");
      if (!r.ok) throw new Error("bad");
      dot.classList.remove("err"); dot.classList.add("ok");
      const data = await r.json();
      const av = $("#aboutVersion"); if (av) av.textContent = data.version || "?";
    } catch {
      dot.classList.remove("ok"); dot.classList.add("err");
    }
  }

  // ---------- wire up ----------
  function bind() {
    $("#newChatBtn").addEventListener("click", () => newChat());
    $("#themeBtn").addEventListener("click", toggleTheme);
    $("#settingsBtn").addEventListener("click", openSettings);
    $("#settingsModal").addEventListener("close", applySettingsFromForm);

    $("#setTemp").addEventListener("input", (e) => ($("#setTempVal").textContent = Number(e.target.value).toFixed(2)));
    $("#setMax").addEventListener("input", (e) => ($("#setMaxVal").textContent = String(e.target.value)));

    $$("#settingsTabs .modal-tab").forEach((b) => b.addEventListener("click", () => setSettingsTab(b.dataset.tab)));
    $$("#providerTabs .provider-tab").forEach((b) => b.addEventListener("click", () => setProviderTab(b.dataset.provider)));
    $("#reloadKeysBtn").addEventListener("click", () => loadProviderKeys(activeKeysProvider));
    $("#saveKeysBtn").addEventListener("click", saveProviderKeys);
    $("#rotateKeysBtn").addEventListener("click", rotateNow);

    $("#searchInput").addEventListener("input", renderSidebar);
    $("#exportChatBtn").addEventListener("click", exportChatMD);
    $("#exportAllBtn").addEventListener("click", exportAll);
    $("#importBtn").addEventListener("click", () => $("#importFile").click());
    $("#importFile").addEventListener("change", (e) => e.target.files[0] && importAll(e.target.files[0]));
    $("#wipeBtn").addEventListener("click", () => {
      if (confirm("Delete ALL conversations? This can't be undone.")) {
        state.chats = [];
        state.activeId = null;
        saveChats();
        localStorage.removeItem(STORAGE.active);
        renderSidebar();
        renderMessages();
      }
    });

    $("#toggleSidebar")?.addEventListener("click", () => $("#sidebar").classList.toggle("open"));

    $("#modelPickBtn").addEventListener("click", (e) => { e.stopPropagation(); toggleModelMenu(); });
    document.addEventListener("click", (e) => {
      if (!e.target.closest("#modelSwitcher")) closeModelMenu();
    });

    const input = $("#input");
    input.addEventListener("input", autosize);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && state.settings.enterSends) {
        e.preventDefault();
        send();
      }
    });
    input.addEventListener("paste", (e) => {
      const items = e.clipboardData?.items || [];
      const imgs = [];
      for (const it of items) if (it.kind === "file" && it.type.startsWith("image/")) imgs.push(it.getAsFile());
      if (imgs.length) { e.preventDefault(); addFiles(imgs); }
    });

    $("#sendBtn").addEventListener("click", send);
    $("#attachBtn").addEventListener("click", () => $("#attachInput").click());
    $("#attachInput").addEventListener("change", (e) => {
      if (e.target.files.length) addFiles(Array.from(e.target.files));
      e.target.value = "";
    });

    document.addEventListener("dragover", (e) => e.preventDefault());
    document.addEventListener("drop", (e) => {
      e.preventDefault();
      if (e.dataTransfer?.files?.length) addFiles(Array.from(e.dataTransfer.files));
    });

    document.addEventListener("keydown", (e) => {
      const meta = e.ctrlKey || e.metaKey;
      if (meta && e.key.toLowerCase() === "n") { e.preventDefault(); newChat(); }
      else if (meta && e.key.toLowerCase() === "j") { e.preventDefault(); toggleTheme(); }
      else if (meta && e.key.toLowerCase() === "m") { e.preventDefault(); toggleModelMenu(); }
      else if (meta && e.key === ",") { e.preventDefault(); openSettings(); }
      else if (meta && e.key.toLowerCase() === "k") { e.preventDefault(); $("#searchInput").focus(); }
      else if (e.key === "Escape" && state.streaming) { abortStream(); }
    });
  }

  // ---------- boot ----------
  async function boot() {
    applyTheme(localStorage.getItem(STORAGE.theme) || "dark");
    bind();
    await loadModels();
    if (!state.chats.length) newChat(true);
    else if (!activeChat()) selectChat(state.chats[0].id);
    else { renderSidebar(); renderMessages(); }
    autosize();
    focusInput();
    checkHealth();
    setInterval(checkHealth, 30000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
