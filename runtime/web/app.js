/* DeepSeek Runtime — web console
 * Talks to the bridge's /v1/sessions API (list / history / stream / cancel / delete).
 * Settings live in localStorage under the legacy `dsrt.*` keys so the old page's
 * values carry over.
 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  };
  const clip = (value, max) => {
    const s = String(value ?? '').replace(/\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
  };
  const randHex = (n) => {
    const a = new Uint8Array(n / 2);
    crypto.getRandomValues(a);
    return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
  };

  const ICONS = {
    chev: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>',
    star: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none"><path d="M12 2.5l2.3 6.1 6.2 2.4-6.2 2.4L12 19.5l-2.3-6.1L3.5 11l6.2-2.4L12 2.5z" fill="currentColor"/><circle cx="18.5" cy="18.5" r="1.5" fill="currentColor" opacity=".7"/></svg>',
    sparkle: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none"><path d="M12 2.5l2.3 6.1 6.2 2.4-6.2 2.4L12 19.5l-2.3-6.1L3.5 11l6.2-2.4L12 2.5z" fill="currentColor"/></svg>',
    terminal: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 7l4.5 5L5 17"/><path d="M12 17h7"/></svg>',
    file: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>',
    skill: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none"><path d="M12 2.5l2.3 6.1 6.2 2.4-6.2 2.4L12 19.5l-2.3-6.1L3.5 11l6.2-2.4L12 2.5z" fill="currentColor"/></svg>',
    wrench: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17l3 3 5.3-5.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-3-3 2.6-2.6z"/></svg>',
    trash: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12"/><path d="M9 7V4h6v3"/></svg>',
  };

  const toolIconSvg = (name) => {
    const n = String(name || '').toLowerCase();
    if (/pwsh|bash|shell|exec|cmd|terminal/.test(n)) return ICONS.terminal;
    if (/skill/.test(n)) return ICONS.skill;
    if (/read|write|edit|file|glob|grep|patch|ls/.test(n)) return ICONS.file;
    return ICONS.wrench;
  };

  // ---- dom -------------------------------------------------------------------

  const app = $('app');
  const sidebarOverlay = $('sidebarOverlay');
  const menuBtn = $('menuBtn');
  const closeSidebarBtn = $('closeSidebar');
  const newChatBtn = $('newChatBtn');
  const refreshSessionsBtn = $('refreshSessionsBtn');
  const sessionListEl = $('sessionList');
  const settingsBtnSide = $('settingsBtnSide');
  const userLabel = $('userLabel');
  const userAvatar = $('userAvatar');
  const sideModelLabel = $('sideModelLabel');
  const chatTitle = $('chatTitle');
  const statusPill = $('statusPill');
  const statusText = $('statusText');
  const modelChip = $('modelChip');
  const modelChipLabel = $('modelChipLabel');
  const settingsBtn = $('settingsBtn');
  const messagesEl = $('messages');
  const inputEl = $('input');
  const sendBtn = $('sendBtn');
  const stopBtn = $('stopBtn');
  const sessionHint = $('sessionHint');

  const settingsModal = $('settingsModal');
  const settingsErrorEl = $('settingsError');
  const settingsTitle = $('settingsTitle');
  const setLlmBase = $('setLlmBase');
  const setLlmKey = $('setLlmKey');
  const setLlmModel = $('setLlmModel');
  const setBase = $('setBase');
  const setUid = $('setUid');
  const setToken = $('setToken');
  const toggleKeyBtn = $('toggleKey');
  const serverInfoEl = $('serverInfo');
  const settingsSave = $('settingsSave');
  const settingsCancel = $('settingsCancel');
  const settingsClose = $('settingsClose');

  const confirmModal = $('confirmModal');
  const confirmTitle = $('confirmTitle');
  const confirmText = $('confirmText');
  const confirmOk = $('confirmOk');
  const confirmCancel = $('confirmCancel');

  const toastEl = $('toast');

  // ---- state -----------------------------------------------------------------

  const LS = {
    uid: 'dsrt.uid', token: 'dsrt.token', base: 'dsrt.base', sid: 'dsrt.sid',
    llmBase: 'dsrt.llmBase', llmKey: 'dsrt.llmKey', llmModel: 'dsrt.llmModel',
  };

  const store = {
    uid: localStorage.getItem(LS.uid) || ('web-' + randHex(8)),
    token: localStorage.getItem(LS.token) || '',
    base: localStorage.getItem(LS.base) || '',
    llmBase: localStorage.getItem(LS.llmBase) || '',
    llmKey: localStorage.getItem(LS.llmKey) || '',
    llmModel: localStorage.getItem(LS.llmModel) || '',
  };

  let sessionId = localStorage.getItem(LS.sid) || null;
  let sessions = [];
  let running = false;
  let currentRun = null;

  let serverModel = '';
  let serverProvider = '';
  let serverEngine = '';
  let serverUsers = null;

  function persistStore() {
    for (const key of Object.keys(LS)) {
      if (key === 'sid') continue;
      localStorage.setItem(LS[key], store[key]);
    }
  }

  function apiBase() {
    const b = store.base.trim();
    return (b || location.origin).replace(/\/+$/, '');
  }

  function authHeaders(extra = {}) {
    const headers = { 'x-user-id': store.uid.trim() || 'web-anon', ...extra };
    if (store.token) headers.authorization = 'Bearer ' + store.token;
    return headers;
  }

  async function api(path, { method = 'GET', body } = {}) {
    const init = { method, headers: authHeaders() };
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(apiBase() + path, init);
    } catch (error) {
      const err = new Error('无法连接桥服务：' + (error?.message || error));
      err.network = true;
      throw err;
    }
    let json = null;
    try { json = await res.json(); } catch {}
    if (!res.ok) {
      const message = json?.error?.message || json?.message || `HTTP ${res.status}`;
      const err = new Error(message);
      err.status = res.status;
      err.code = json?.error?.code || json?.code;
      throw err;
    }
    return json;
  }

  // ---- toast / confirm -------------------------------------------------------

  let toastTimer = null;
  function toast(message, isError = false) {
    toastEl.textContent = message;
    toastEl.hidden = false;
    toastEl.className = 'toast show' + (isError ? ' error' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.classList.remove('show');
      setTimeout(() => { if (!toastEl.classList.contains('show')) toastEl.hidden = true; }, 220);
    }, isError ? 3800 : 2400);
  }

  let confirmResolve = null;
  function confirmDialog({ title, text, okText = '确认' }) {
    confirmTitle.textContent = title;
    confirmText.textContent = text;
    confirmOk.textContent = okText;
    confirmModal.hidden = false;
    confirmOk.focus();
    return new Promise((resolve) => { confirmResolve = resolve; });
  }
  function resolveConfirm(value) {
    confirmModal.hidden = true;
    const resolve = confirmResolve;
    confirmResolve = null;
    if (resolve) resolve(value);
  }
  confirmOk.addEventListener('click', () => resolveConfirm(true));
  confirmCancel.addEventListener('click', () => resolveConfirm(false));
  confirmModal.addEventListener('click', (e) => { if (e.target === confirmModal) resolveConfirm(false); });

  // ---- markdown --------------------------------------------------------------

  const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));

  function inlineFormat(raw) {
    const stash = [];
    const keep = (html) => {
      stash.push(html);
      return '\u0001' + (stash.length - 1) + '\u0001';
    };
    let s = escapeHtml(raw);
    s = s.replace(/`([^`\n]+)`/g, (m, code) => keep('<code class="inline">' + code + '</code>'));
    s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, label, url) => {
      const target = url.replace(/&amp;/g, '&');
      if (/^(https?:\/\/|mailto:)/i.test(target)) {
        return keep('<a href="' + escapeHtml(target) + '" target="_blank" rel="noopener noreferrer">' + label + '</a>');
      }
      return label;
    });
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    s = s.replace(/\u0001(\d+)\u0001/g, (m, idx) => stash[Number(idx)]);
    return s;
  }

  function renderCodeBlock(lang, code) {
    return '<div class="code-block"><div class="code-block-head"><span>' +
      escapeHtml(lang || 'code') +
      '</span><button class="copy-btn" type="button">复制</button></div><pre><code>' +
      escapeHtml(code) +
      '</code></pre></div>';
  }

  function startsBlock(lines, idx) {
    const raw = lines[idx];
    const t = raw.trim();
    if (!t) return true;
    if (/^\u0000CODE\d+\u0000$/.test(t)) return true;
    if (/^#{1,4}\s/.test(t)) return true;
    if (/^>/.test(t)) return true;
    if (/^([-*_])(\s*\1){2,}\s*$/.test(t)) return true;
    if (/^([-*+]|\d+[.)])\s+/.test(raw)) return true;
    if (t.includes('|') && idx + 1 < lines.length &&
      /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[idx + 1])) return true;
    return false;
  }

  function renderMarkdown(source) {
    let text = String(source ?? '').replace(/\r\n/g, '\n');
    const codeBlocks = [];
    text = text.replace(/```([^\n`]*)\n([\s\S]*?)(?:```|$)/g, (m, lang, code) => {
      codeBlocks.push({ lang: lang.trim(), code: code.replace(/\n$/, '') });
      return '\u0000CODE' + (codeBlocks.length - 1) + '\u0000';
    });

    const lines = text.split('\n');
    let html = '';
    let i = 0;
    const isBlank = (s) => !s.trim();
    const splitRow = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

    while (i < lines.length) {
      const raw = lines[i];
      const t = raw.trim();
      if (isBlank(t)) { i += 1; continue; }

      const codeMatch = /^\u0000CODE(\d+)\u0000$/.exec(t);
      if (codeMatch) {
        const block = codeBlocks[Number(codeMatch[1])];
        html += renderCodeBlock(block.lang, block.code);
        i += 1;
        continue;
      }

      let m;
      if ((m = /^(#{1,4})\s+(.*)$/.exec(t))) {
        const level = m[1].length;
        html += '<h' + level + '>' + inlineFormat(m[2]) + '</h' + level + '>';
        i += 1;
        continue;
      }

      if (/^([-*_])(\s*\1){2,}\s*$/.test(t)) {
        html += '<hr>';
        i += 1;
        continue;
      }

      if (t.startsWith('>')) {
        const buf = [];
        while (i < lines.length && lines[i].trim().startsWith('>')) {
          buf.push(lines[i].trim().replace(/^>\s?/, ''));
          i += 1;
        }
        html += '<blockquote>' + buf.map(inlineFormat).join('<br>') + '</blockquote>';
        continue;
      }

      if (t.includes('|') && i + 1 < lines.length &&
        /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1])) {
        const headers = splitRow(raw);
        i += 2;
        const rows = [];
        while (i < lines.length && !isBlank(lines[i]) && lines[i].includes('|')) {
          rows.push(splitRow(lines[i]));
          i += 1;
        }
        html += '<table><thead><tr>' + headers.map((h) => '<th>' + inlineFormat(h) + '</th>').join('') + '</tr></thead><tbody>' +
          rows.map((r) => '<tr>' + r.map((c) => '<td>' + inlineFormat(c) + '</td>').join('') + '</tr>').join('') +
          '</tbody></table>';
        continue;
      }

      if (/^([-*+]|\d+[.)])\s+/.test(raw)) {
        const ordered = /^\s*\d+[.)]\s+/.test(raw);
        const items = [];
        while (i < lines.length) {
          const cur = lines[i];
          if (/^\s*([-*+]|\d+[.)])\s+/.test(cur)) {
            items.push(cur.replace(/^\s*([-*+]|\d+[.)])\s+/, ''));
            i += 1;
          } else if (cur.trim() && /^\s{2,}/.test(cur) && items.length) {
            items[items.length - 1] += '\n' + cur.trim();
            i += 1;
          } else {
            break;
          }
        }
        html += ordered ? '<ol>' : '<ul>';
        for (const item of items) html += '<li>' + inlineFormat(item).replace(/\n/g, '<br>') + '</li>';
        html += ordered ? '</ol>' : '</ul>';
        continue;
      }

      const buf = [];
      do {
        buf.push(lines[i].trim());
        i += 1;
      } while (i < lines.length && !startsBlock(lines, i));
      html += '<p>' + buf.map(inlineFormat).join('<br>') + '</p>';
    }

    return html;
  }

  messagesEl.addEventListener('click', async (e) => {
    const btn = e.target.closest && e.target.closest('.copy-btn');
    if (!btn) return;
    const code = btn.closest('.code-block')?.querySelector('code');
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code.textContent || '');
      btn.textContent = '已复制';
      setTimeout(() => { btn.textContent = '复制'; }, 1500);
    } catch {
      toast('复制失败，请手动选择文本', true);
    }
  });

  // ---- scrolling & composer --------------------------------------------------

  function nearBottom() {
    return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 180;
  }
  function scrollToBottom(force) {
    if (force || nearBottom()) messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function autosize() {
    inputEl.style.height = 'auto';
    inputEl.style.height = Math.min(inputEl.scrollHeight, 180) + 'px';
  }

  function relTime(ts) {
    const t = typeof ts === 'number' ? ts : Date.parse(ts);
    if (!t || Number.isNaN(t)) return '';
    const diff = Date.now() - t;
    if (diff < 60_000) return '刚刚';
    if (diff < 3_600_000) return Math.floor(diff / 60_000) + ' 分钟前';
    if (diff < 86_400_000) return Math.floor(diff / 3_600_000) + ' 小时前';
    if (diff < 7 * 86_400_000) return Math.floor(diff / 86_400_000) + ' 天前';
    const d = new Date(t);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function formatClock(ts) {
    const t = typeof ts === 'number' ? ts : Date.parse(ts);
    if (!t || Number.isNaN(t)) return '';
    const d = new Date(t);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  // ---- welcome & basic messages ----------------------------------------------

  const WELCOME_HTML = `
    <div class="welcome-logo" aria-hidden="true">
      <svg width="34" height="34" viewBox="0 0 24 24" fill="none">
        <path d="M12 2.5l2.3 6.1 6.2 2.4-6.2 2.4L12 19.5l-2.3-6.1L3.5 11l6.2-2.4L12 2.5z" fill="currentColor"/>
        <circle cx="18.5" cy="18.5" r="1.8" fill="currentColor" opacity=".7"/>
      </svg>
    </div>
    <h2>有什么可以帮你？</h2>
    <p>我可以执行命令、读写文件、调用技能和 MCP —— 随时告诉我你想完成什么。</p>
    <div class="suggestions">
      <button class="suggestion" type="button" data-prompt="帮我看看当前工作目录下有哪些文件">查看当前目录文件</button>
      <button class="suggestion" type="button" data-prompt="写一个 hello.txt，内容是 Hello World">创建 hello.txt</button>
      <button class="suggestion" type="button" data-prompt="列一下你现在可用的技能">查看可用技能</button>
      <button class="suggestion" type="button" data-prompt="总结一下这个工作区最近生成的文件">总结工作区文件</button>
    </div>`;

  function showWelcome() {
    messagesEl.innerHTML = '';
    const wrap = el('div', 'welcome');
    wrap.id = 'welcome';
    wrap.innerHTML = WELCOME_HTML;
    messagesEl.appendChild(wrap);
    wrap.querySelectorAll('.suggestion').forEach((btn) => {
      btn.addEventListener('click', () => {
        inputEl.value = btn.dataset.prompt || '';
        autosize();
        submitInput();
      });
    });
  }

  function hideWelcome() {
    const w = $('welcome');
    if (w && w.parentNode) w.remove();
  }

  function appendUserMessage(text, time) {
    hideWelcome();
    const msg = el('div', 'msg user');
    const body = el('div', 'msg-body');
    const bubble = el('div', 'user-bubble', text);
    body.appendChild(bubble);
    if (time) {
      const meta = el('div', 'msg-meta');
      meta.style.justifyContent = 'flex-end';
      meta.textContent = formatClock(time);
      body.appendChild(meta);
    }
    const avatar = el('div', 'msg-avatar', '我');
    msg.append(body, avatar);
    messagesEl.appendChild(msg);
    return msg;
  }

  // ---- assistant view (shared by live stream and history) --------------------

  function toolPreview(args) {
    if (args === undefined || args === null || args === '') return '';
    let obj = args;
    if (typeof args === 'string') {
      try { obj = JSON.parse(args); } catch { return clip(args, 90); }
    }
    if (obj && typeof obj === 'object') {
      if (typeof obj.command === 'string') return clip(obj.command, 90);
      if (typeof obj.path === 'string') return clip(obj.path, 90);
      if (typeof obj.file_path === 'string') return clip(obj.file_path, 90);
      if (typeof obj.name === 'string' && Object.keys(obj).length <= 2) return clip(obj.name, 90);
      if (typeof obj.query === 'string') return clip(obj.query, 90);
      if (typeof obj.url === 'string') return clip(obj.url, 90);
      try { return clip(JSON.stringify(obj), 90); } catch { return ''; }
    }
    return clip(String(args), 90);
  }

  function formatArgs(args) {
    if (args === undefined || args === null || args === '') return '';
    if (typeof args === 'string') {
      try { return JSON.stringify(JSON.parse(args), null, 2); } catch { return args; }
    }
    try { return JSON.stringify(args, null, 2); } catch { return String(args); }
  }

  function createAssistantView() {
    const msg = el('div', 'msg assistant');
    const avatar = el('div', 'msg-avatar');
    avatar.innerHTML = ICONS.star;
    const body = el('div', 'msg-body assistant-body');
    const timeline = el('div', 'timeline');
    const loading = el('div', 'loading-dots');
    loading.innerHTML = '<span></span><span></span><span></span>';
    const cursor = el('span', 'typing-cursor');
    cursor.hidden = true;
    const errorBox = el('div', 'msg-error');
    errorBox.hidden = true;
    const meta = el('div', 'msg-meta');
    meta.hidden = true;
    timeline.append(loading, cursor);
    body.append(timeline, errorBox, meta);
    msg.append(avatar, body);

    const blocks = [];
    let rafPending = false;
    let live = false;

    function flushDirty() {
      rafPending = false;
      for (const block of blocks) {
        if (block.type === 'text' && block.dirty) {
          block.dom.innerHTML = renderMarkdown(block.raw);
          block.dirty = false;
        }
      }
    }
    function scheduleFlush() {
      if (rafPending) return;
      rafPending = true;
      requestAnimationFrame(() => {
        flushDirty();
        scrollToBottom(false);
      });
    }
    function collapseReasoning() {
      for (const block of blocks) {
        if (block.type === 'reasoning' && !block.closed) {
          block.dom.open = false;
          block.closed = true;
        }
      }
    }
    function updateLoading() {
      loading.hidden = !live || blocks.length > 0;
      cursor.hidden = !live || blocks.length === 0;
      if (live && blocks.length) timeline.appendChild(cursor);
    }

    const view = {
      msg,

      addReasoning(text) {
        if (!text) return null;
        const last = blocks[blocks.length - 1];
        if (last && last.type === 'reasoning' && !last.closed) {
          last.raw += text;
          last.bodyEl.textContent = last.raw;
          scrollToBottom(false);
          return last;
        }
        const wrap = el('details', 'thinking');
        wrap.open = true;
        const summary = el('summary');
        summary.innerHTML = '<span class="chev">' + ICONS.chev + '</span><span class="sparkle">' + ICONS.sparkle + '</span><span>思考过程</span>';
        const bodyEl = el('div', 'thinking-body');
        bodyEl.textContent = text;
        wrap.append(summary, bodyEl);
        const block = { type: 'reasoning', raw: text, dom: wrap, bodyEl, closed: false };
        blocks.push(block);
        timeline.insertBefore(wrap, cursor);
        updateLoading();
        scrollToBottom(false);
        return block;
      },

      addText(text) {
        if (!text) return null;
        collapseReasoning();
        const last = blocks[blocks.length - 1];
        if (last && last.type === 'text') {
          last.raw += text;
          last.dirty = true;
          scheduleFlush();
          return last;
        }
        const dom = el('div', 'answer md');
        const block = { type: 'text', raw: text, dom, dirty: true };
        blocks.push(block);
        timeline.insertBefore(dom, cursor);
        updateLoading();
        scheduleFlush();
        return block;
      },

      addTool(call) {
        const callId = String(call.callId ?? call.id ?? '');
        const name = String(call.name ?? 'tool');
        const argsText = formatArgs(call.arguments);
        if (callId) {
          const existing = blocks.find((b) => b.type === 'tool' && b.callId === callId);
          if (existing) return existing;
        }
        const sameTraffic = blocks.find((b) => b.type === 'tool' && b.sig === name + '|' + argsText && (!b.callId || !callId));
        if (sameTraffic) {
          if (callId) sameTraffic.callId = callId;
          return sameTraffic;
        }
        collapseReasoning();
        const card = el('div', 'tool-card');
        const head = el('button', 'tool-card-head');
        head.type = 'button';
        const chev = el('span', 'chev');
        chev.innerHTML = ICONS.chev;
        const icon = el('span', 'tool-icon');
        icon.innerHTML = toolIconSvg(call.name);
        const nameEl = el('span', 'tool-name', String(call.name || 'tool'));
        const previewEl = el('span', 'tool-preview', toolPreview(call.arguments));
        const stateEl = el('span', 'tool-state');
        const spin = el('span', 'spin');
        stateEl.appendChild(spin);
        head.append(chev, icon, nameEl, previewEl, stateEl);

        const cardBody = el('div', 'tool-card-body');
        cardBody.hidden = true;
        const argsWrap = el('div');
        if (argsText) {
          argsWrap.append(el('div', 'tool-label', '参数'), el('pre', 'tool-pre', argsText));
        }
        const resWrap = el('div');
        resWrap.hidden = true;
        const resPre = el('pre', 'tool-pre');
        resWrap.append(el('div', 'tool-label', '结果'), resPre);
        cardBody.append(argsWrap, resWrap);
        card.append(head, cardBody);
        head.addEventListener('click', () => {
          const open = card.classList.toggle('open');
          cardBody.hidden = !open;
        });

        const block = {
          type: 'tool', callId, name, sig: name + '|' + argsText,
          dom: card, card, bodyEl: cardBody, stateEl, previewEl, resWrap, resPre, resolved: false,
        };
        blocks.push(block);
        timeline.insertBefore(card, cursor);
        updateLoading();
        scrollToBottom(false);
        return block;
      },

      setToolResult(callId, output, isError) {
        const id = String(callId ?? '');
        let target = null;
        for (let i = blocks.length - 1; i >= 0; i -= 1) {
          const block = blocks[i];
          if (block.type !== 'tool') continue;
          if (id ? block.callId === id : !block.resolved) { target = block; break; }
        }
        if (!target) target = view.addTool({ callId: id, name: 'tool', arguments: '' });
        target.resolved = true;
        const text = output === null || output === undefined || output === '' ? '（无输出）' : String(output);
        target.resPre.textContent = text;
        target.resPre.classList.toggle('err', Boolean(isError));
        target.resWrap.hidden = false;
        target.stateEl.className = 'tool-state ' + (isError ? 'err' : 'ok');
        target.stateEl.textContent = isError ? '失败' : '完成';
        if (isError) {
          target.card.classList.add('open');
          target.bodyEl.hidden = false;
        }
        scrollToBottom(false);
      },

      markToolPending(callId, name, args) {
        const block = view.addTool({ callId, name, arguments: args });
        if (!block.resolved) {
          block.stateEl.className = 'tool-state';
          block.stateEl.textContent = '未完成';
        }
        return block;
      },

      setNote(text) {
        meta.hidden = false;
        meta.textContent = text;
      },

      finalize({ status = 'completed', error = '', finalText = '', time = null } = {}) {
        const hasText = blocks.some((b) => b.type === 'text' && b.raw.trim());
        if (finalText && !hasText) view.addText(finalText);
        const hasAnything = blocks.length > 0;
        if (!hasAnything && status === 'completed' && !error) view.addText('（无文本输出）');
        live = false;
        loading.hidden = true;
        cursor.hidden = true;
        cursor.remove();
        flushDirty();
        const hasAnswer = blocks.some((b) => b.type === 'text' && b.raw.trim());
        for (const block of blocks) {
          if (block.type === 'reasoning' && !block.closed) {
            if (hasAnswer || status !== 'error') block.dom.open = false;
            block.closed = true;
          }
        }
        if (status === 'error') {
          errorBox.hidden = false;
          errorBox.innerHTML = '';
          errorBox.append(el('span', 'err-title', '运行出错'), el('span', '', error || '任务执行失败'));
        }
        meta.hidden = false;
        meta.innerHTML = '';
        const bits = [];
        if (time) bits.push(formatClock(time));
        if (status === 'aborted') bits.push('已停止');
        if (status === 'error') bits.push('失败');
        if (bits.length) meta.textContent = bits.join(' · ');
        else meta.hidden = true;
        scrollToBottom(false);
      },
    };

    // Show the cursor only once the run actually starts streaming.
    view.startLive = () => {
      live = true;
      updateLoading();
    };

    return view;
  }

  function renderHistory(history) {
    messagesEl.innerHTML = '';
    const items = Array.isArray(history.items) ? history.items : [];
    if (!items.length) { showWelcome(); return; }
    for (const item of items) {
      if (item.role === 'user') {
        appendUserMessage(item.text, item.time);
        continue;
      }
      if (item.role !== 'assistant') continue;
      const view = createAssistantView();
      messagesEl.appendChild(view.msg);
      for (const part of Array.isArray(item.parts) ? item.parts : []) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'reasoning' && part.text) {
          view.addReasoning(part.text);
        } else if (part.type === 'text' && part.text) {
          view.addText(part.text);
        } else if (part.type === 'tool') {
          view.addTool({ callId: part.callId, name: part.name, arguments: part.arguments });
          if (part.result !== null && part.result !== undefined) {
            view.setToolResult(part.callId, part.result, part.isError);
          } else {
            view.markToolPending(part.callId, part.name, part.arguments);
          }
        }
      }
      const status = item.status === 'error' ? 'error' : item.status === 'aborted' ? 'aborted' : 'completed';
      view.finalize({ status, error: item.error || '', time: item.time });
    }
    scrollToBottom(true);
  }

  // ---- header / labels -------------------------------------------------------

  function setTitle(text) {
    const title = String(text || '').trim() || '新对话';
    chatTitle.textContent = title;
    chatTitle.title = title;
    document.title = title === '新对话' ? 'DeepSeek Runtime' : title + ' · DeepSeek Runtime';
  }

  function updateSessionHint() {
    if (sessionId) {
      sessionHint.textContent = '会话 ' + sessionId.slice(0, 18) + '…';
      sessionHint.title = sessionId;
    } else {
      sessionHint.textContent = '新对话';
      sessionHint.title = '';
    }
  }

  function setSessionId(id) {
    sessionId = id || null;
    if (sessionId) localStorage.setItem(LS.sid, sessionId);
    else localStorage.removeItem(LS.sid);
    updateSessionHint();
    renderSessionList();
  }

  function refreshLabels() {
    const uid = store.uid.trim() || 'web-anon';
    userLabel.textContent = uid;
    userAvatar.textContent = (uid[0] || 'U').toUpperCase();
    const hasRelay = Boolean(store.llmBase.trim() && store.llmKey.trim());
    const model = store.llmModel.trim();
    if (hasRelay) {
      const chip = model ? model + ' · 中转站' : '中转站（未指定模型）';
      modelChipLabel.textContent = chip;
      sideModelLabel.textContent = model ? '中转站 · ' + model : '中转站（未指定模型）';
    } else if (serverModel) {
      modelChipLabel.textContent = serverModel + ' · 服务端默认';
      sideModelLabel.textContent = '服务端默认 · ' + serverModel;
    } else {
      modelChipLabel.textContent = '未配置中转站';
      sideModelLabel.textContent = '未配置中转站';
    }
    modelChip.classList.toggle('ok', hasRelay || Boolean(serverModel));
  }

  function renderServerInfo() {
    const parts = [];
    if (serverEngine) parts.push('引擎：' + serverEngine);
    if (serverModel) parts.push('服务端默认模型：' + serverModel);
    if (serverProvider) parts.push('提供方：' + serverProvider);
    if (serverUsers !== null) parts.push('活跃用户：' + serverUsers);
    serverInfoEl.textContent = parts.join(' · ');
  }

  function setRunningUI(on) {
    sendBtn.disabled = on;
    stopBtn.hidden = !on;
    stopBtn.disabled = false;
    if (on) {
      statusPill.hidden = false;
      statusPill.className = 'status-pill running';
      statusText.textContent = '运行中';
    } else {
      statusPill.hidden = true;
      statusPill.className = 'status-pill';
      statusText.textContent = '';
    }
  }

  // ---- sessions --------------------------------------------------------------

  async function refreshSessions(silent = false) {
    try {
      const data = await api('/v1/sessions');
      sessions = Array.isArray(data?.sessions) ? data.sessions : [];
      renderSessionList();
      if (sessionId) {
        const current = sessions.find((s) => s.sessionId === sessionId);
        if (current && current.title) setTitle(current.title);
      }
    } catch (error) {
      if (!silent) toast('获取会话列表失败：' + error.message, true);
      if (!sessions.length) {
        sessionListEl.innerHTML = '';
        sessionListEl.appendChild(el('div', 'session-list-empty', '暂无历史对话'));
      }
    }
  }

  function renderSessionList() {
    sessionListEl.innerHTML = '';
    if (!sessions.length) {
      sessionListEl.appendChild(el('div', 'session-list-empty', '暂无历史对话'));
      return;
    }
    for (const s of sessions) {
      const item = el('div', 'session-item' + (s.sessionId === sessionId ? ' active' : ''));
      item.setAttribute('role', 'button');
      item.tabIndex = 0;
      const main = el('div', 'session-item-main');
      const title = el('div', 'session-title', s.title || '新对话');
      title.title = s.title || '新对话';
      const meta = el('div', 'session-meta');
      if (s.state === 'running') {
        const dot = el('span', 'session-live-dot');
        dot.title = '运行中';
        meta.appendChild(dot);
      }
      const bits = [];
      if (s.turns) bits.push(s.turns + ' 轮');
      if (s.updatedAt) bits.push(relTime(s.updatedAt));
      if (s.model) bits.push(s.model);
      meta.appendChild(document.createTextNode(bits.join(' · ')));
      main.append(title, meta);

      const del = el('button', 'session-delete');
      del.type = 'button';
      del.title = '删除会话';
      del.setAttribute('aria-label', '删除会话');
      del.innerHTML = ICONS.trash;
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        deleteSession(s);
      });
      item.append(main, del);

      const open = () => {
        if (running) { toast('正在运行中，请先停止当前任务', true); return; }
        if (s.sessionId === sessionId) { closeSidebar(); return; }
        openSession(s.sessionId);
      };
      item.addEventListener('click', open);
      item.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
      });
      sessionListEl.appendChild(item);
    }
  }

  function openSidebar() { app.classList.add('sidebar-open'); }
  function closeSidebar() { app.classList.remove('sidebar-open'); }

  async function openSession(id) {
    if (running) { toast('正在运行中，请先停止当前任务', true); return; }
    try {
      const history = await api('/v1/sessions/' + encodeURIComponent(id) + '/history');
      setSessionId(id);
      renderHistory(history);
      setTitle(history.title || '新对话');
      closeSidebar();
    } catch (error) {
      if (error.status === 404) {
        toast('该会话没有可显示的历史记录', true);
        if (id === sessionId) {
          setSessionId(null);
          setTitle('新对话');
          showWelcome();
        }
        refreshSessions(true);
      } else {
        toast('加载会话失败：' + error.message, true);
      }
    }
  }

  async function deleteSession(s) {
    if (running && s.sessionId === sessionId) { toast('会话正在运行中，请先停止', true); return; }
    const ok = await confirmDialog({
      title: '删除会话',
      text: '确定删除「' + (s.title || '新对话') + '」吗？会话记录会从磁盘删除，无法恢复。',
      okText: '删除',
    });
    if (!ok) return;
    try {
      await api('/v1/sessions/' + encodeURIComponent(s.sessionId), { method: 'DELETE' });
      toast('会话已删除');
      if (s.sessionId === sessionId) {
        setSessionId(null);
        setTitle('新对话');
        showWelcome();
      }
      await refreshSessions(true);
    } catch (error) {
      toast('删除失败：' + error.message, true);
    }
  }

  function startNewChat() {
    if (running) { toast('正在运行中，请先停止当前任务', true); return; }
    setSessionId(null);
    setTitle('新对话');
    showWelcome();
    closeSidebar();
    inputEl.focus();
  }

  // ---- settings --------------------------------------------------------------

  function openSettings(errorMsg = '') {
    setLlmBase.value = store.llmBase;
    setLlmKey.value = store.llmKey;
    setLlmModel.value = store.llmModel;
    setBase.value = store.base;
    setUid.value = store.uid;
    setToken.value = store.token;
    setLlmKey.type = 'password';
    toggleKeyBtn.textContent = '显示';
    settingsErrorEl.hidden = !errorMsg;
    settingsErrorEl.textContent = errorMsg || '';
    renderServerInfo();
    settingsModal.hidden = false;
    setTimeout(() => {
      if (errorMsg) (setLlmBase.value && !setLlmKey.value ? setLlmKey : setLlmBase).focus();
      else setLlmBase.focus();
    }, 30);
  }

  function closeSettings() {
    settingsModal.hidden = true;
  }

  function validateLlmFields(fields) {
    const { llmBase, llmKey } = fields;
    if (!llmBase && !llmKey) return '';
    if (llmBase && !llmKey) return '已填写中转站地址，但缺少 API Key。';
    if (!llmBase && llmKey) return '已填写 API Key，但缺少中转站地址（需包含 /v1）。';
    if (!/^https?:\/\//i.test(llmBase)) return '中转站地址需要以 http:// 或 https:// 开头，并包含 /v1。';
    if (llmKey.includes('\\')) {
      return 'API Key 看起来是文件路径（含反斜杠），不是令牌。请到中转站控制台「令牌」页复制 sk- 开头的完整 Key 再保存。';
    }
    return '';
  }

  function currentLlmConfig() {
    const fields = {
      llmBase: store.llmBase.trim(),
      llmKey: store.llmKey.trim(),
      llmModel: store.llmModel.trim(),
    };
    const error = validateLlmFields(fields);
    if (error) return { error };
    if (!fields.llmBase && !fields.llmKey) return { llm: null };
    const llm = { baseUrl: fields.llmBase, apiKey: fields.llmKey };
    if (fields.llmModel) llm.model = fields.llmModel;
    return { llm };
  }

  async function saveSettings() {
    const next = {
      llmBase: setLlmBase.value.trim(),
      llmKey: setLlmKey.value.trim(),
      llmModel: setLlmModel.value.trim(),
      base: setBase.value.trim(),
      uid: setUid.value.trim() || store.uid || ('web-' + randHex(8)),
      token: setToken.value,
    };
    const error = validateLlmFields(next);
    if (error) {
      settingsErrorEl.hidden = false;
      settingsErrorEl.textContent = error;
      return;
    }
    if (next.base && !/^https?:\/\//i.test(next.base)) {
      settingsErrorEl.hidden = false;
      settingsErrorEl.textContent = '桥地址需要以 http:// 或 https:// 开头。';
      return;
    }
    const prev = { ...store };
    Object.assign(store, next);
    persistStore();
    closeSettings();
    refreshLabels();
    renderServerInfo();
    toast('设置已保存');

    if (running) return;

    if (prev.base !== store.base || prev.token !== store.token) {
      await bootData();
    } else if (prev.uid !== store.uid) {
      sessionId = null;
      localStorage.removeItem(LS.sid);
      setSessionId(null);
      setTitle('新对话');
      showWelcome();
      await refreshSessions(true);
    }
  }

  // ---- streaming run ---------------------------------------------------------

  function consumeSSE(buffer, onEvent) {
    buffer = buffer.replace(/\r\n/g, '\n');
    let idx;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const raw = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      let event = 'message';
      const dataLines = [];
      for (const line of raw.split('\n')) {
        if (!line || line.startsWith(':')) continue;
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
      }
      if (!dataLines.length) continue;
      let payload;
      try { payload = JSON.parse(dataLines.join('\n')); } catch { continue; }
      onEvent(event, payload);
    }
    return buffer;
  }

  const contentText = (content, sep = '') => {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join(sep);
  };

  function handleStreamEvent(eventName, payload, ctx) {
    if (!payload || typeof payload !== 'object') return;
    if (eventName === 'result') {
      if (payload.sessionId && payload.sessionId !== sessionId) setSessionId(payload.sessionId);
      ctx.finalText = payload.finalResponse || '';
      ctx.sawResult = true;
      return;
    }
    if (eventName === 'error') {
      ctx.errors.push(payload.message || payload.error?.message || '运行失败');
      return;
    }
    if (eventName === 'cancelled') {
      ctx.cancelled = true;
      return;
    }
    if (eventName !== 'notification') return;

    const params = payload.params || {};
    if (params.sessionId && params.sessionId !== sessionId) setSessionId(params.sessionId);

    if (payload.method === 'session.status') {
      ctx.status = params.status;
      return;
    }
    if (payload.method !== 'session.event') return;

    const ev = params.event || {};
    const data = ev.data || {};
    switch (ev.type) {
      case 'assistant/message': {
        ctx.view.setNote('');
        const parts = Array.isArray(data.message?.content) ? data.message.content : [];
        for (const part of parts) {
          if (!part || typeof part !== 'object') continue;
          if (part.type === 'reasoning' && typeof part.text === 'string' && part.text) {
            ctx.view.addReasoning(part.text);
          } else if (part.type === 'text' && typeof part.text === 'string' && part.text) {
            ctx.view.addText(part.text);
          } else if (part.type === 'tool-call' && (part.name || part.toolName)) {
            ctx.view.addTool({
              callId: part.id ?? part.callId ?? '',
              name: part.name ?? part.toolName,
              arguments: part.arguments,
            });
          }
        }
        break;
      }
      case 'tool/call': {
        ctx.view.addTool({ callId: data.callId ?? '', name: data.name ?? 'tool', arguments: data.arguments });
        break;
      }
      case 'tool/result': {
        const callId = String(data.message?.toolCallId ?? data.toolCallId ?? '');
        const output = contentText(data.message?.content, '\n');
        ctx.view.setToolResult(callId, output, Boolean(data.message?.isError));
        break;
      }
      case 'turn/end': {
        const reason = data.reason || {};
        if (reason.kind === 'error') {
          ctx.errors.push(reason.error?.message || reason.error?.code || '模型请求失败');
        } else if (reason.kind === 'aborted') {
          ctx.cancelled = true;
        }
        break;
      }
      case 'session/title': {
        if (typeof data.title === 'string' && data.title.trim()) setTitle(data.title.trim());
        break;
      }
      case 'llm/retry': {
        ctx.view.setNote('模型请求重试 ' + (data.retry ?? '?') + '/' + (data.maxRetries ?? '?') +
          (data.failure?.message ? '：' + clip(data.failure.message, 80) : ''));
        break;
      }
      default:
        break;
    }
  }

  function finishRun(ctx) {
    if (ctx.runningTracker && currentRun === ctx.runningTracker) currentRun = null;
    if (!ctx.sawResult && !ctx.cancelled && !ctx.errors.length) {
      ctx.errors.push('连接已结束但未收到结果，请重试');
    }
    let status = 'completed';
    if (ctx.cancelled) status = 'aborted';
    if (ctx.errors.length) status = 'error';
    ctx.view.finalize({ status, error: ctx.errors.join('；'), finalText: ctx.finalText });
    running = false;
    setRunningUI(false);
    inputEl.focus();
    refreshSessions(true);
  }

  async function sendPrompt(text) {
    if (running) { toast('正在运行中，请稍候或点击停止', true); return; }
    const cfg = currentLlmConfig();
    if (cfg.error) { toast(cfg.error, true); openSettings(cfg.error); return; }
    const llm = cfg.llm;

    running = true;
    setRunningUI(true);
    hideWelcome();
    appendUserMessage(text);
    const view = createAssistantView();
    view.startLive();
    messagesEl.appendChild(view.msg);
    scrollToBottom(true);

    if (!sessionId && chatTitle.textContent === '新对话') setTitle(clip(text, 40));

    const tracker = { controller: new AbortController(), cancelCalled: false };
    currentRun = tracker;
    const ctx = {
      view, finalText: '', errors: [], cancelled: false, sawResult: false, status: '',
      runningTracker: tracker,
    };

    try {
      if (!sessionId) {
        const created = await api('/v1/sessions', { method: 'POST', body: llm ? { llm } : {} });
        setSessionId(created.sessionId);
      }
      const body = { input: text };
      if (llm) body.llm = llm;

      const resp = await fetch(apiBase() + '/v1/sessions/' + encodeURIComponent(sessionId) + '/messages/stream', {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify(body),
        signal: tracker.controller.signal,
      });
      if (!resp.ok || !resp.body) {
        let message = 'HTTP ' + resp.status;
        try {
          const json = await resp.json();
          message = json?.error?.message || json?.message || message;
        } catch {}
        if (resp.status === 401) message = '鉴权失败：' + message + '（请检查设置里的 Token）';
        throw new Error(message);
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        buffer = consumeSSE(buffer, (name, data) => handleStreamEvent(name, data, ctx));
      }
      buffer += decoder.decode();
      consumeSSE(buffer + '\n\n', (name, data) => handleStreamEvent(name, data, ctx));
    } catch (error) {
      if (error && error.name === 'AbortError') {
        if (!tracker.cancelCalled) ctx.errors.push('请求已中断');
      } else {
        ctx.errors.push(error?.message || String(error));
      }
    } finally {
      finishRun(ctx);
    }
  }

  function submitInput() {
    const text = inputEl.value;
    if (!text.trim()) return;
    if (running) { toast('正在运行中，请稍候或点击停止', true); return; }
    const cfg = currentLlmConfig();
    if (cfg.error) { toast(cfg.error, true); openSettings(cfg.error); return; }
    inputEl.value = '';
    autosize();
    sendPrompt(text.trim());
  }

  async function stopRun() {
    if (!running || !currentRun || !sessionId) return;
    const tracker = currentRun;
    tracker.cancelCalled = true;
    stopBtn.disabled = true;
    statusText.textContent = '正在停止…';
    try {
      await api('/v1/sessions/' + encodeURIComponent(sessionId) + '/cancel', { method: 'POST' });
    } catch (error) {
      toast('停止请求失败：' + error.message, true);
    }
    setTimeout(() => {
      if (currentRun === tracker) {
        ctxAbort(tracker);
      }
    }, 12000);
  }

  function ctxAbort(tracker) {
    try { tracker.controller.abort(); } catch {}
  }

  // ---- health / boot ---------------------------------------------------------

  async function fetchHealth() {
    try {
      const res = await fetch(apiBase() + '/healthz');
      if (!res.ok) return;
      const h = await res.json();
      serverModel = typeof h?.model === 'string' ? h.model : '';
      serverProvider = typeof h?.provider === 'string' ? h.provider : '';
      serverEngine = typeof h?.engine === 'string' ? h.engine : '';
      serverUsers = typeof h?.users === 'number' ? h.users : null;
      refreshLabels();
      renderServerInfo();
    } catch {}
  }

  async function bootData() {
    await fetchHealth();
    await refreshSessions(true);
    if (sessionId) {
      const target = sessionId;
      try {
        const history = await api('/v1/sessions/' + encodeURIComponent(target) + '/history');
        if (sessionId !== target) return;
        renderHistory(history);
        setTitle(history.title || '新对话');
      } catch (error) {
        if (sessionId !== target) return;
        if (error.status === 404) {
          setSessionId(null);
          setTitle('新对话');
          showWelcome();
        } else {
          showWelcome();
          toast('加载会话失败：' + error.message, true);
        }
      }
    } else {
      showWelcome();
    }
  }

  // ---- events ----------------------------------------------------------------

  sendBtn.addEventListener('click', submitInput);
  stopBtn.addEventListener('click', stopRun);
  inputEl.addEventListener('input', autosize);
  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      submitInput();
    }
  });

  newChatBtn.addEventListener('click', startNewChat);
  refreshSessionsBtn.addEventListener('click', () => {
    refreshSessions(false);
    toast('已刷新会话列表');
  });
  menuBtn.addEventListener('click', openSidebar);
  closeSidebarBtn.addEventListener('click', closeSidebar);
  sidebarOverlay.addEventListener('click', closeSidebar);

  settingsBtn.addEventListener('click', () => openSettings());
  settingsBtnSide.addEventListener('click', () => openSettings());
  modelChip.addEventListener('click', () => openSettings());
  settingsCancel.addEventListener('click', closeSettings);
  settingsClose.addEventListener('click', closeSettings);
  settingsSave.addEventListener('click', saveSettings);
  settingsModal.addEventListener('click', (e) => { if (e.target === settingsModal) closeSettings(); });
  toggleKeyBtn.addEventListener('click', () => {
    const show = setLlmKey.type === 'password';
    setLlmKey.type = show ? 'text' : 'password';
    toggleKeyBtn.textContent = show ? '隐藏' : '显示';
  });
  [setLlmBase, setLlmKey, setLlmModel, setBase, setUid, setToken].forEach((input) => {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); saveSettings(); }
    });
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!confirmModal.hidden) { resolveConfirm(false); return; }
    if (!settingsModal.hidden) { closeSettings(); return; }
    if (app.classList.contains('sidebar-open')) closeSidebar();
  });

  persistStore();
  refreshLabels();
  updateSessionHint();
  autosize();
  inputEl.focus();
  bootData();
})();
