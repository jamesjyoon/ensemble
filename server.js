// Ensemble standalone server: serves the app, relays model calls to the
// provider the user picks, and connects Google (Gmail, Calendar, Drive,
// Docs, Sheets) with OAuth. No dependencies: Node 18+ only.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/* ---------- config ---------- */
const ROOT = __dirname;
(function loadEnv() {
  const f = path.join(ROOT, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
})();
const PORT = +process.env.PORT || 8787;
const HOST = process.env.HOST || '127.0.0.1';
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const ACCESS_TOKEN = process.env.ACCESS_TOKEN || '';
const LOOPBACK = /^(127\.|localhost$|::1$)/.test(HOST);
const ALLOW_CUSTOM_URL = LOOPBACK || process.env.ALLOW_CUSTOM_LLM_URL === '1';
const DATA = path.join(ROOT, '.data');
const HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`, new URL(BASE_URL).host.toLowerCase(), ...String(process.env.EXTRA_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)]);
const ORIGINS = new Set([...HOSTS].map(h => `http://${h}`).concat([...HOSTS].map(h => `https://${h}`)));
const safeEq = (a, b) => { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const TOKEN_FILE = path.join(DATA, 'google-token.json');

// Model providers. Hosted ones have fixed addresses here; local and custom
// ones take the address the user enters.
const PROVIDERS = {
  anthropic: {kind: 'anthropic', base: 'https://api.anthropic.com/v1', env: 'ANTHROPIC_API_KEY'},
  openai: {kind: 'openai', base: 'https://api.openai.com/v1', env: 'OPENAI_API_KEY'},
  gemini: {kind: 'openai', base: 'https://generativelanguage.googleapis.com/v1beta/openai', env: 'GEMINI_API_KEY'},
  openrouter: {kind: 'openai', base: 'https://openrouter.ai/api/v1', env: 'OPENROUTER_API_KEY'},
  groq: {kind: 'openai', base: 'https://api.groq.com/openai/v1', env: 'GROQ_API_KEY'},
  mistral: {kind: 'openai', base: 'https://api.mistral.ai/v1', env: 'MISTRAL_API_KEY'},
  ollama: {kind: 'openai', base: process.env.OLLAMA_URL || 'http://localhost:11434/v1', local: true},
  lmstudio: {kind: 'openai', base: process.env.LMSTUDIO_URL || 'http://localhost:1234/v1', local: true},
  custom: {kind: 'openai', base: '', custom: true, env: 'CUSTOM_LLM_API_KEY'},
};

/* ---------- http helpers ---------- */
const send = (res, status, body, type = 'application/json') => {
  res.writeHead(status, {'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'});
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
};
const fail = (res, status, code, message) => send(res, status, {error: {code, message}});
const readBody = req => new Promise((resolve, reject) => {
  let size = 0; const chunks = [];
  req.on('data', c => { size += c.length; if (size > 4e6) { reject(new Error('Request too large')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(new Error('Body is not JSON')); } });
  req.on('error', reject);
});
class ApiError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
async function fetchJSON(url, opts = {}, timeoutMs = 120000) {
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {...opts, signal: ctrl.signal});
    const text = await r.text();
    let data; try { data = text ? JSON.parse(text) : {}; } catch (e) { data = text; }
    if (!r.ok) {
      const msg = (data && (data.error?.message || data.error?.status || data.message || (typeof data.error === 'string' && data.error))) || (typeof data === 'string' ? data.slice(0, 300) : '') || `HTTP ${r.status}`;
      throw new ApiError(r.status, r.status === 401 ? 'needs_reauth' : 'upstream_error', String(msg));
    }
    return data;
  } catch (e) {
    if (e instanceof ApiError) throw e;
    if (e.name === 'AbortError') throw new ApiError(504, 'server_unavailable', `No answer from ${new URL(url).host} in time.`);
    throw new ApiError(502, 'server_unavailable', `Couldn’t reach ${new URL(url).host}: ${e.cause?.code || e.message}`);
  } finally { clearTimeout(t); }
}

/* ---------- models ---------- */
function resolveProvider(p) {
  const pre = PROVIDERS[p?.provider];
  if (!pre) throw new ApiError(400, 'bad_request', 'Unknown provider.');
  let base = pre.base;
  if (pre.custom || pre.local) {
    const want = String(p.baseUrl || pre.base || '').trim().replace(/\/$/, '');
    if (!/^https?:\/\//.test(want)) throw new ApiError(400, 'bad_request', 'Enter the provider’s base URL, starting with http:// or https://.');
    if (!ALLOW_CUSTOM_URL && want !== pre.base) throw new ApiError(403, 'bad_request', 'This server only allows custom model addresses when it runs on localhost, or with ALLOW_CUSTOM_LLM_URL=1.');
    base = want;
  }
  const key = String(p.apiKey || (pre.env && process.env[pre.env]) || '');
  if (!pre.local && !pre.custom && !key) throw new ApiError(400, 'missing_key', `Add an API key for this provider in Models, or set ${pre.env} on the server.`);
  return {...pre, base, key};
}
function toOpenAI(messages) {
  return messages.map(m => {
    if (m.role === 'tool') return {role: 'tool', tool_call_id: m.tool_call_id, content: String(m.content ?? '')};
    if (m.role === 'assistant' && m.tool_calls?.length) return {role: 'assistant', content: m.content || null, tool_calls: m.tool_calls.map(c => ({id: c.id, type: 'function', function: {name: c.name, arguments: JSON.stringify(c.arguments ?? {})}}))};
    return {role: m.role, content: String(m.content ?? '')};
  });
}
function toAnthropic(messages) {
  const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
  const out = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      const block = {type: 'tool_result', tool_use_id: m.tool_call_id, content: String(m.content ?? '')};
      const last = out[out.length - 1];
      if (last && last.role === 'user' && Array.isArray(last.content) && last.content.every(b => b.type === 'tool_result')) last.content.push(block);
      else out.push({role: 'user', content: [block]});
    } else if (m.role === 'assistant') {
      const blocks = [];
      if (m.content) blocks.push({type: 'text', text: String(m.content)});
      for (const c of m.tool_calls || []) blocks.push({type: 'tool_use', id: c.id, name: c.name, input: c.arguments ?? {}});
      out.push({role: 'assistant', content: blocks.length ? blocks : [{type: 'text', text: '(empty)'}]});
    } else out.push({role: 'user', content: String(m.content ?? '')});
  }
  return {system, messages: out};
}
function parseArgs(a) {
  if (a && typeof a === 'object') return {args: a};
  if (!a) return {args: {}};
  try { const v = JSON.parse(a); return {args: v && typeof v === 'object' ? v : {}}; } catch (e) { return {args: {}, parse_error: String(a).slice(0, 300)}; }
}
async function chat(body) {
  const p = resolveProvider(body.profile);
  const model = String(body.profile?.model || '').trim();
  if (!model) throw new ApiError(400, 'bad_request', 'Pick a model for this provider in Models.');
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const maxTokens = Math.min(+body.max_tokens || 8192, 32000);
  if (p.kind === 'anthropic') {
    const {system, messages: msgs} = toAnthropic(messages);
    const data = await fetchJSON(`${p.base}/messages`, {method: 'POST', headers: {'content-type': 'application/json', 'x-api-key': p.key, 'anthropic-version': '2023-06-01'}, body: JSON.stringify({model, max_tokens: maxTokens, ...(system ? {system} : {}), messages: msgs, ...(tools.length ? {tools: tools.map(t => ({name: t.name, description: t.description || '', input_schema: t.parameters || {type: 'object', properties: {}}}))} : {})})}, 300000);
    const content = data.content || [];
    return {text: content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim(), tool_calls: content.filter(b => b.type === 'tool_use').map(b => ({id: b.id, name: b.name, arguments: b.input || {}})), stop: data.stop_reason === 'max_tokens' ? 'length' : data.stop_reason || '', usage: data.usage || null};
  }
  const headers = {'content-type': 'application/json'};
  if (p.key) headers.authorization = `Bearer ${p.key}`;
  if (body.profile.provider === 'openrouter') { headers['HTTP-Referer'] = BASE_URL; headers['X-Title'] = 'Ensemble'; }
  const req = {model, messages: toOpenAI(messages), ...(tools.length ? {tools: tools.map(t => ({type: 'function', function: {name: t.name, description: t.description || '', parameters: t.parameters || {type: 'object', properties: {}}}}))} : {})};
  if (body.profile.provider !== 'openai') req.max_tokens = maxTokens;
  const data = await fetchJSON(`${p.base}/chat/completions`, {method: 'POST', headers, body: JSON.stringify(req)}, p.local ? 600000 : 300000);
  const ch = data.choices?.[0];
  if (!ch) throw new ApiError(502, 'upstream_error', 'The model returned no answer.');
  const msg = ch.message || {};
  const text = Array.isArray(msg.content) ? msg.content.map(c => c.text || '').join('') : (msg.content || '');
  return {text: String(text).replace(/<think>[\s\S]*?<\/think>/g, '').trim(), tool_calls: (msg.tool_calls || []).map((c, i) => { const {args, parse_error} = parseArgs(c.function?.arguments); return {id: c.id || `call_${Date.now()}_${i}`, name: c.function?.name || '', arguments: args, ...(parse_error ? {parse_error} : {})}; }), stop: ch.finish_reason || '', usage: data.usage || null};
}
async function listModels(profile) {
  const p = resolveProvider(profile);
  const headers = p.kind === 'anthropic' ? {'x-api-key': p.key, 'anthropic-version': '2023-06-01'} : (p.key ? {authorization: `Bearer ${p.key}`} : {});
  const data = await fetchJSON(`${p.base}/models${p.kind === 'anthropic' ? '?limit=100' : ''}`, {headers}, 15000);
  const list = Array.isArray(data) ? data : (data.data || data.models || []);
  return list.map(m => typeof m === 'string' ? m : (m.id || m.name)).filter(Boolean).map(s => String(s).replace(/^models\//, '')).sort();
}
async function probeLocal(base) {
  try { const r = await fetchJSON(`${base}/models`, {}, 800); return (r.data || []).map(m => m.id).filter(Boolean); } catch (e) { return null; }
}

/* ---------- Google OAuth ---------- */
const SCOPES = ['https://www.googleapis.com/auth/gmail.modify', 'https://www.googleapis.com/auth/calendar', 'https://www.googleapis.com/auth/drive.readonly', 'https://www.googleapis.com/auth/drive.file', 'https://www.googleapis.com/auth/documents', 'https://www.googleapis.com/auth/spreadsheets'];
const googleConfigured = () => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
const states = new Map();
let token = null;
try { token = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')); } catch (e) { token = null; }
function saveToken(t) {
  token = t;
  fs.mkdirSync(DATA, {recursive: true, mode: 0o700});
  if (t) fs.writeFileSync(TOKEN_FILE, JSON.stringify(t), {mode: 0o600}); else fs.rmSync(TOKEN_FILE, {force: true});
}
async function accessToken() {
  if (!token) throw new ApiError(401, 'server_not_connected', 'Google isn’t connected. Connect it on the Models and apps page.');
  if (token.expires_at && Date.now() < token.expires_at - 60000) return token.access_token;
  if (!token.refresh_token) throw new ApiError(401, 'needs_reauth', 'Google sign-in expired. Connect Google again on the Models and apps page.');
  const data = await fetchJSON('https://oauth2.googleapis.com/token', {method: 'POST', headers: {'content-type': 'application/x-www-form-urlencoded'}, body: new URLSearchParams({client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, refresh_token: token.refresh_token, grant_type: 'refresh_token'})}, 15000)
    .catch(e => { throw new ApiError(401, 'needs_reauth', 'Google sign-in expired. Connect Google again on the Models and apps page.'); });
  saveToken({...token, access_token: data.access_token, expires_at: Date.now() + (data.expires_in || 3600) * 1000});
  return token.access_token;
}
async function g(url, opts = {}) {
  const tok = await accessToken();
  const headers = {authorization: `Bearer ${tok}`, ...(opts.json !== undefined ? {'content-type': 'application/json'} : {}), ...(opts.headers || {})};
  return fetchJSON(url, {method: opts.method || (opts.json !== undefined || opts.body ? 'POST' : 'GET'), headers, body: opts.json !== undefined ? JSON.stringify(opts.json) : opts.body}, 60000);
}
const qs = o => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();

/* ---------- time zones ---------- */
function zoneParts(d, tz) {
  const f = new Intl.DateTimeFormat('en-US', {timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short'});
  const o = {}; for (const p of f.formatToParts(d)) o[p.type] = p.value; return o;
}
const localISO = (d, tz) => { const p = zoneParts(d, tz); return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`; };
function toUTC(s, tz) {
  if (!s) return null;
  if (/[zZ]|[+-]\d\d:?\d\d$/.test(s)) return new Date(s);
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:T(\d\d):(\d\d)(?::(\d\d))?)?/.exec(s);
  if (!m) return new Date(s);
  const want = Date.UTC(+m[1], m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
  let t = want;
  for (let i = 0; i < 2; i++) { const p = zoneParts(new Date(t), tz); const got = Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second); t += want - got; }
  return new Date(t);
}

/* ---------- Gmail ---------- */
const GM = 'https://gmail.googleapis.com/gmail/v1/users/me';
let meEmail = '';
const me = async () => meEmail || (meEmail = (await g(`${GM}/profile`)).emailAddress || '');
const hdr = (m, n) => (m.payload?.headers || []).find(h => h.name.toLowerCase() === n.toLowerCase())?.value || '';
const b64d = s => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
const stripHtml = h => String(h).replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|tr|h\d)>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*/g, '\n\n').trim();
function findPart(p, type) {
  if (!p) return '';
  if (p.mimeType === type && p.body?.data && !p.filename) return b64d(p.body.data);
  for (const q of p.parts || []) { const t = findPart(q, type); if (t) return t; }
  return '';
}
const bodyText = p => findPart(p, 'text/plain') || stripHtml(findPart(p, 'text/html'));
function attachments(p, out = []) { if (!p) return out; if (p.filename) out.push({filename: p.filename, mimeType: p.mimeType, size: p.body?.size}); for (const q of p.parts || []) attachments(q, out); return out; }
const clipS = (s, n) => (s && s.length > n ? s.slice(0, n) + ' …[trimmed]' : s);
const threadUrl = id => `https://mail.google.com/mail/u/0/#all/${id}`;
function msgView(m, format = 'PLAIN_TEXT') {
  const v = {id: m.id, threadId: m.threadId, from: hdr(m, 'From'), to: hdr(m, 'To'), cc: hdr(m, 'Cc') || undefined, date: hdr(m, 'Date'), labelIds: m.labelIds, viewUrl: threadUrl(m.threadId)};
  if (format !== 'METADATA_ONLY') { v.subject = hdr(m, 'Subject'); v.snippet = m.snippet; }
  if (format === 'PLAIN_TEXT' || format === 'FULL_CONTENT') { v.body = clipS(bodyText(m.payload), 12000); const a = attachments(m.payload); if (a.length) v.attachments = a; }
  return v;
}
const splitAddrs = s => String(s || '').split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map(x => x.trim()).filter(Boolean);
const addrOf = s => (/<([^>]+)>/.exec(s)?.[1] || s).trim().toLowerCase();
const encHeader = s => /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
function rawMessage({to, cc, bcc, subject, body, inReplyTo, references}) {
  const list = v => (Array.isArray(v) ? v : v ? [v] : []).join(', ');
  const headers = [list(to) && `To: ${list(to)}`, list(cc) && `Cc: ${list(cc)}`, list(bcc) && `Bcc: ${list(bcc)}`, `Subject: ${encHeader(subject || '')}`, inReplyTo && `In-Reply-To: ${inReplyTo}`, references && `References: ${references}`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: base64'].filter(Boolean);
  const b = Buffer.from(String(body || ''), 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');
  return Buffer.from(headers.join('\r\n') + '\r\n\r\n' + b, 'utf8').toString('base64url');
}
const bodyOf = a => a.body || (a.htmlBody ? stripHtml(a.htmlBody) : '');
async function replyHeaders(messageId) {
  const m = await g(`${GM}/messages/${messageId}?format=metadata&metadataHeaders=Subject&metadataHeaders=Message-ID&metadataHeaders=References&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Reply-To`);
  const subj = hdr(m, 'Subject'); const mid = hdr(m, 'Message-ID');
  return {m, threadId: m.threadId, subject: /^re:/i.test(subj) ? subj : `Re: ${subj}`, inReplyTo: mid, references: [hdr(m, 'References'), mid].filter(Boolean).join(' ')};
}
async function threadMeta(id) {
  const t = await g(`${GM}/threads/${id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Date`);
  const msgs = t.messages || []; const first = msgs[0] || {}; const last = msgs[msgs.length - 1] || {};
  return {id, subject: hdr(first, 'Subject'), from: hdr(last, 'From'), to: hdr(last, 'To'), date: hdr(last, 'Date'), snippet: last.snippet, messageCount: msgs.length, labelIds: [...new Set(msgs.flatMap(x => x.labelIds || []))], viewUrl: threadUrl(id)};
}
const gmail = {
  async search_threads(a) {
    const r = await g(`${GM}/threads?${qs({q: a.query, maxResults: Math.min(+a.pageSize || 20, 50), pageToken: a.pageToken, includeSpamTrash: a.includeTrash})}`);
    const ids = (r.threads || []).map(t => t.id);
    if (a.view === 'THREAD_VIEW_IDS_ONLY') return {threads: ids.map(id => ({id})), nextPageToken: r.nextPageToken};
    return {threads: await Promise.all(ids.map(threadMeta)), nextPageToken: r.nextPageToken, resultSizeEstimate: r.resultSizeEstimate};
  },
  async get_thread(a) {
    const f = a.messageFormat || 'PLAIN_TEXT';
    const t = await g(`${GM}/threads/${encodeURIComponent(a.threadId)}?format=${f === 'METADATA_ONLY' || f === 'MINIMAL' ? 'metadata' : 'full'}`);
    return {id: t.id, viewUrl: threadUrl(t.id), messages: (t.messages || []).filter(m => !(m.labelIds || []).includes('DRAFT')).map(m => msgView(m, f))};
  },
  async get_message(a) {
    const f = a.messageFormat || 'PLAIN_TEXT';
    return msgView(await g(`${GM}/messages/${encodeURIComponent(a.messageId)}?format=${f === 'METADATA_ONLY' || f === 'MINIMAL' ? 'metadata' : 'full'}`), f);
  },
  async list_drafts(a) {
    const r = await g(`${GM}/drafts?${qs({q: a.query, maxResults: Math.min(+a.pageSize || 20, 50)})}`);
    const full = a.view === 'DRAFT_VIEW_FULL';
    const drafts = await Promise.all((r.drafts || []).map(async d => { const x = await g(`${GM}/drafts/${d.id}?format=${full ? 'full' : 'metadata'}`); return {id: x.id, ...msgView(x.message, full ? 'PLAIN_TEXT' : 'MINIMAL')}; }));
    return {drafts, nextPageToken: r.nextPageToken};
  },
  async list_labels() { const r = await g(`${GM}/labels`); return {labels: (r.labels || []).map(l => ({id: l.id, name: l.name, type: l.type}))}; },
  async create_draft(a) {
    let extra = {};
    if (a.replyToMessageId) { const h = await replyHeaders(a.replyToMessageId); extra = {threadId: h.threadId, inReplyTo: h.inReplyTo, references: h.references, subject: a.subject || h.subject}; }
    const d = await g(`${GM}/drafts`, {json: {message: {raw: rawMessage({...a, body: bodyOf(a), ...extra, subject: extra.subject || a.subject}), ...(extra.threadId ? {threadId: extra.threadId} : {})}}});
    return {id: d.id, threadId: d.message?.threadId, viewUrl: `https://mail.google.com/mail/u/0/#drafts?compose=${d.message?.id || ''}`};
  },
  async update_draft(a) {
    const cur = await g(`${GM}/drafts/${encodeURIComponent(a.draftId)}?format=full`);
    const m = cur.message || {};
    const pick = (v, h) => (Array.isArray(v) ? v.length : v) ? v : splitAddrs(hdr(m, h));
    const d = await g(`${GM}/drafts/${encodeURIComponent(a.draftId)}`, {method: 'PUT', json: {message: {threadId: m.threadId, raw: rawMessage({to: pick(a.to, 'To'), cc: pick(a.cc, 'Cc'), bcc: pick(a.bcc, 'Bcc'), subject: a.subject || hdr(m, 'Subject'), body: bodyOf(a) || bodyText(m.payload), inReplyTo: hdr(m, 'In-Reply-To'), references: hdr(m, 'References')})}}});
    return {id: d.id, threadId: d.message?.threadId};
  },
  async delete_draft(a) { await g(`${GM}/drafts/${encodeURIComponent(a.draftId)}`, {method: 'DELETE'}); return {deleted: true, draftId: a.draftId}; },
  async send_message(a) {
    if (a.draftId) { const m = await g(`${GM}/drafts/send`, {json: {id: a.draftId}}); return {id: m.id, threadId: m.threadId, viewUrl: threadUrl(m.threadId)}; }
    if (![].concat(a.to || [], a.cc || [], a.bcc || []).length) throw new ApiError(400, 'tool_error', 'Add at least one recipient.');
    let extra = {};
    if (a.replyToMessageId) { const h = await replyHeaders(a.replyToMessageId); extra = {threadId: h.threadId, inReplyTo: h.inReplyTo, references: h.references}; }
    const threadId = a.replyThreadId || extra.threadId;
    const m = await g(`${GM}/messages/send`, {json: {raw: rawMessage({...a, body: bodyOf(a), ...extra}), ...(threadId ? {threadId} : {})}});
    return {id: m.id, threadId: m.threadId, viewUrl: threadUrl(m.threadId)};
  },
  async reply(a) {
    const h = await replyHeaders(a.messageId); const self = (await me()).toLowerCase();
    let to = a.to && a.to.length ? a.to : splitAddrs(hdr(h.m, 'Reply-To') || hdr(h.m, 'From'));
    let cc = a.cc || [];
    if (a.replyAll && !(a.cc && a.cc.length)) { const seen = new Set(to.map(addrOf).concat(self)); cc = splitAddrs(hdr(h.m, 'To')).concat(splitAddrs(hdr(h.m, 'Cc'))).filter(x => { const k = addrOf(x); if (seen.has(k)) return false; seen.add(k); return true; }); }
    to = to.filter(x => addrOf(x) !== self || to.length === 1);
    const m = await g(`${GM}/messages/send`, {json: {threadId: h.threadId, raw: rawMessage({to, cc, bcc: a.bcc, subject: h.subject, body: bodyOf(a), inReplyTo: h.inReplyTo, references: h.references})}});
    return {id: m.id, threadId: m.threadId, viewUrl: threadUrl(m.threadId)};
  },
  async forward(a) {
    const o = await g(`${GM}/messages/${encodeURIComponent(a.messageId)}?format=full`);
    const subj = hdr(o, 'Subject');
    const text = `${a.forwardText || ''}\n\n---------- Forwarded message ---------\nFrom: ${hdr(o, 'From')}\nDate: ${hdr(o, 'Date')}\nSubject: ${subj}\nTo: ${hdr(o, 'To')}\n\n${bodyText(o.payload)}`;
    const m = await g(`${GM}/messages/send`, {json: {raw: rawMessage({to: a.to, cc: a.cc, bcc: a.bcc, subject: /^fwd?:/i.test(subj) ? subj : `Fwd: ${subj}`, body: text})}});
    const att = attachments(o.payload);
    return {id: m.id, threadId: m.threadId, originalMessageId: a.messageId, viewUrl: threadUrl(m.threadId), ...(att.length ? {note: 'Attachments of the original were not forwarded by this server.'} : {})};
  },
  async label_thread(a) { const t = await g(`${GM}/threads/${encodeURIComponent(a.threadId)}/modify`, {json: {addLabelIds: a.labelIds || []}}); return {id: t.id, viewUrl: threadUrl(t.id)}; },
  async unlabel_thread(a) { const t = await g(`${GM}/threads/${encodeURIComponent(a.threadId)}/modify`, {json: {removeLabelIds: a.labelIds || []}}); return {id: t.id, viewUrl: threadUrl(t.id)}; },
  async trash_thread(a) { const t = await g(`${GM}/threads/${encodeURIComponent(a.threadId)}/trash`, {json: {}}); return {id: t.id, trashed: true}; },
  async untrash_thread(a) { const t = await g(`${GM}/threads/${encodeURIComponent(a.threadId)}/untrash`, {json: {}}); return {id: t.id, trashed: false}; },
};

/* ---------- Calendar ---------- */
const CAL = 'https://www.googleapis.com/calendar/v3';
const calId = a => encodeURIComponent(a.calendarId || 'primary');
const sendUpdates = l => ({NONE: 'none', EXTERNAL_ONLY: 'externalOnly', ALL: 'all'})[l] || 'all';
function eventView(e) {
  return {id: e.id, summary: e.summary, start: e.start?.dateTime || e.start?.date, end: e.end?.dateTime || e.end?.date, allDay: !!e.start?.date, location: e.location, description: clipS(e.description ? stripHtml(e.description) : undefined, 3000), status: e.status, eventType: e.eventType, organizer: e.organizer?.email, attendees: (e.attendees || []).map(x => ({email: x.email, name: x.displayName, responseStatus: x.responseStatus, self: x.self || undefined, organizer: x.organizer || undefined, optional: x.optional || undefined})), meetUrl: e.hangoutLink, htmlLink: e.htmlLink, recurringEventId: e.recurringEventId};
}
function when(s, tz, allDay) {
  if (allDay) return {date: String(s).slice(0, 10)};
  return /[zZ]|[+-]\d\d:?\d\d$/.test(s) ? {dateTime: s} : {dateTime: String(s).length === 16 ? s + ':00' : s, timeZone: tz};
}
const EVTYPE = {FOCUS_TIME: 'focusTime', OUT_OF_OFFICE: 'outOfOffice', WORKING_LOCATION: 'workingLocation'};
const calendar = {
  async list_calendars(a) { const r = await g(`${CAL}/users/me/calendarList?${qs({maxResults: a.pageSize || 100})}`); return {calendars: (r.items || []).map(c => ({id: c.id, summary: c.summaryOverride || c.summary, primary: c.primary || undefined, accessRole: c.accessRole, timeZone: c.timeZone}))}; },
  async list_events(a, tz) {
    const start = a.startTime ? toUTC(a.startTime, tz) : new Date();
    const end = a.endTime ? toUTC(a.endTime, tz) : new Date(start.getTime() + 7 * 864e5);
    const orderBy = a.orderBy === 'lastModified' ? 'updated' : 'startTime';
    const r = await g(`${CAL}/calendars/${calId(a)}/events?${qs({timeMin: start.toISOString(), timeMax: end.toISOString(), singleEvents: true, orderBy, q: a.fullText, maxResults: Math.min(+a.pageSize || 50, 250), timeZone: tz})}`);
    let events = (r.items || []).map(eventView);
    if (a.orderBy === 'startTimeDesc') events = events.reverse();
    return {events, timeZone: r.timeZone};
  },
  async search_events(a, tz) {
    const r = await g(`${CAL}/calendars/primary/events?${qs({q: a.query, singleEvents: true, orderBy: 'startTime', timeMin: new Date(Date.now() - 180 * 864e5).toISOString(), maxResults: Math.min(+a.pageSize || 20, 50), timeZone: tz})}`);
    return {events: (r.items || []).map(eventView)};
  },
  async get_event(a) { return eventView(await g(`${CAL}/calendars/${calId(a)}/events/${encodeURIComponent(a.eventId)}`)); },
  async suggest_time(a, tz) {
    const t0 = Math.max(toUTC(a.startTime, tz).getTime(), Date.now()), t1 = toUTC(a.endTime, tz).getTime();
    const dur = (+a.durationMinutes || 30) * 60000, pref = a.preferences || {};
    const [sh, sm] = String(pref.startHour || '09:00').split(':').map(Number), [eh, em] = String(pref.endHour || '18:00').split(':').map(Number);
    const noWeekends = pref.excludeWeekends !== false, want = Math.min(+pref.pageSize || 5, 20);
    const items = [{id: 'primary'}].concat((a.attendeeEmails || []).map(id => ({id})));
    const fb = await g(`${CAL}/freeBusy`, {json: {timeMin: new Date(t0).toISOString(), timeMax: new Date(t1).toISOString(), timeZone: tz, items}});
    const omitted = [], busy = [];
    for (const [id, c] of Object.entries(fb.calendars || {})) { if (c.errors?.length) omitted.push(id); for (const b of c.busy || []) busy.push([Date.parse(b.start), Date.parse(b.end)]); }
    const slots = [];
    let t = Math.ceil(t0 / 1800000) * 1800000;
    while (t + dur <= t1 && slots.length < want) {
      const p = zoneParts(new Date(t), tz), q = zoneParts(new Date(t + dur), tz);
      const mins = +p.hour * 60 + +p.minute, endMins = +q.hour * 60 + +q.minute;
      const ok = !(noWeekends && (p.weekday === 'Sat' || p.weekday === 'Sun')) && mins >= sh * 60 + sm && endMins <= eh * 60 + em && p.day === q.day && !busy.some(([s, e]) => s < t + dur && e > t);
      if (ok) { slots.push({start: localISO(new Date(t), tz), end: localISO(new Date(t + dur), tz)}); t += dur; } else t += 1800000;
    }
    return {timeZone: tz, slots, omittedAttendees: omitted.length ? omitted : undefined};
  },
  async create_event(a, tz) {
    const body = {summary: a.summary, description: a.description, location: a.location, start: when(a.startTime, tz, a.allDay), end: when(a.endTime, tz, a.allDay), attendees: (a.attendees || []).map(x => ({email: x.email, optional: x.optionalAttendee || undefined})), recurrence: a.recurrenceData, eventType: EVTYPE[a.eventType], transparency: a.availability === 'AVAILABILITY_FREE' ? 'transparent' : undefined};
    if (a.addGoogleMeetUrl) body.conferenceData = {createRequest: {requestId: crypto.randomUUID(), conferenceSolutionKey: {type: 'hangoutsMeet'}}};
    return eventView(await g(`${CAL}/calendars/${calId(a)}/events?${qs({conferenceDataVersion: a.addGoogleMeetUrl ? 1 : undefined, sendUpdates: sendUpdates(a.notificationLevel)})}`, {json: body}));
  },
  async update_event(a, tz) {
    const cur = await g(`${CAL}/calendars/${calId(a)}/events/${encodeURIComponent(a.eventId)}`);
    const patch = {};
    for (const k of ['summary', 'description', 'location']) if (a[k] !== undefined) patch[k] = a[k];
    if (a.startTime || a.endTime) {
      const s = a.startTime ? toUTC(a.startTime, tz) : new Date(cur.start.dateTime || cur.start.date);
      const oldLen = new Date(cur.end.dateTime || cur.end.date) - new Date(cur.start.dateTime || cur.start.date);
      patch.start = when(a.startTime || cur.start.dateTime || cur.start.date, tz, a.allDay);
      patch.end = when(a.endTime || localISO(new Date(s.getTime() + oldLen), tz), tz, a.allDay);
    }
    if (a.addedAttendees?.length || a.removedAttendeeEmails?.length) {
      const drop = new Set((a.removedAttendeeEmails || []).map(x => x.toLowerCase()));
      const list = (cur.attendees || []).filter(x => !drop.has(String(x.email).toLowerCase()));
      for (const x of a.addedAttendees || []) if (!list.some(y => y.email?.toLowerCase() === x.email.toLowerCase())) list.push({email: x.email});
      patch.attendees = list;
    }
    if (a.addGoogleMeetUrl) patch.conferenceData = {createRequest: {requestId: crypto.randomUUID(), conferenceSolutionKey: {type: 'hangoutsMeet'}}};
    return eventView(await g(`${CAL}/calendars/${calId(a)}/events/${encodeURIComponent(a.eventId)}?${qs({conferenceDataVersion: a.addGoogleMeetUrl ? 1 : undefined, sendUpdates: a.notificationLevel ? sendUpdates(a.notificationLevel) : (patch.attendees || patch.start ? 'all' : 'none')})}`, {method: 'PATCH', json: patch}));
  },
  async delete_event(a) { await g(`${CAL}/calendars/${calId(a)}/events/${encodeURIComponent(a.eventId)}?${qs({sendUpdates: sendUpdates(a.notificationLevel)})}`, {method: 'DELETE'}); return {deleted: true, eventId: a.eventId}; },
  async respond_to_event(a) {
    const cur = await g(`${CAL}/calendars/${calId(a)}/events/${encodeURIComponent(a.eventId)}`);
    const atts = cur.attendees || []; const mine = atts.find(x => x.self);
    if (!mine) throw new ApiError(400, 'tool_error', 'You aren’t a guest on this event, so there is nothing to RSVP to.');
    mine.responseStatus = a.responseStatus; if (a.responseComment) mine.comment = a.responseComment;
    return eventView(await g(`${CAL}/calendars/${calId(a)}/events/${encodeURIComponent(a.eventId)}?${qs({sendUpdates: sendUpdates(a.notificationLevel || 'EXTERNAL_ONLY')})}`, {method: 'PATCH', json: {attendees: atts}}));
  },
};

/* ---------- Drive, Docs, Sheets ---------- */
const DR = 'https://www.googleapis.com/drive/v3';
const FILE_FIELDS = 'id,name,mimeType,modifiedTime,viewedByMeTime,webViewLink,owners(displayName,emailAddress),size';
function driveQuery(q) {
  let s = String(q || '').trim();
  s = s.replace(/\btitle\b(?=\s*(contains|=|!=))/g, 'name').replace(/\bowner\s*=\s*'([^']+)'/g, "'$1' in owners").replace(/\bowner\s*!=\s*'([^']+)'/g, "not '$1' in owners").replace(/\bparentId\s*=\s*'([^']+)'/g, "'$1' in parents");
  return s ? `(${s}) and trashed = false` : 'trashed = false';
}
const fileView = f => ({id: f.id, title: f.name, mimeType: f.mimeType, modifiedTime: f.modifiedTime, viewedByMeTime: f.viewedByMeTime, owner: f.owners?.[0]?.displayName, viewUrl: f.webViewLink, size: f.size});
const drive = {
  async search_files(a) {
    const order = /^viewedByMeTime/.test(a.orderBy || '') ? 'viewedByMeTime desc' : /^modifiedTime/.test(a.orderBy || '') ? 'modifiedTime desc' : undefined;
    const r = await g(`${DR}/files?${qs({q: driveQuery(a.query), orderBy: order, pageSize: Math.min(+a.pageSize || 20, 100), pageToken: a.pageToken, fields: `nextPageToken,files(${FILE_FIELDS})`, includeItemsFromAllDrives: true, supportsAllDrives: true})}`);
    return {files: (r.files || []).map(fileView), nextPageToken: r.nextPageToken};
  },
  async list_recent_files(a) {
    const order = a.orderBy === 'lastModified' ? 'modifiedTime desc' : a.orderBy === 'lastModifiedByMe' ? 'modifiedByMeTime desc' : 'viewedByMeTime desc';
    const r = await g(`${DR}/files?${qs({q: 'trashed = false', orderBy: order, pageSize: Math.min(+a.pageSize || 10, 100), fields: `files(${FILE_FIELDS})`})}`);
    return {files: (r.files || []).map(fileView)};
  },
  async get_file_metadata(a) { return fileView(await g(`${DR}/files/${encodeURIComponent(a.fileId)}?${qs({fields: FILE_FIELDS + ',description,parents', supportsAllDrives: true})}`)); },
  async read_file_content(a) {
    const f = await g(`${DR}/files/${encodeURIComponent(a.fileId)}?${qs({fields: 'id,name,mimeType,webViewLink', supportsAllDrives: true})}`);
    const exp = {'application/vnd.google-apps.document': 'text/plain', 'application/vnd.google-apps.spreadsheet': 'text/csv', 'application/vnd.google-apps.presentation': 'text/plain'}[f.mimeType];
    let text;
    if (exp) text = await g(`${DR}/files/${f.id}/export?${qs({mimeType: exp})}`);
    else if (/^text\/|json|xml|csv/.test(f.mimeType)) text = await g(`${DR}/files/${f.id}?alt=media`);
    else return {id: f.id, title: f.name, mimeType: f.mimeType, viewUrl: f.webViewLink, note: 'This server reads Google Docs, Sheets, Slides and text files. Open this file to read it.'};
    if (typeof text !== 'string') text = JSON.stringify(text);
    return {id: f.id, title: f.name, mimeType: f.mimeType, viewUrl: f.webViewLink, content: clipS(text, 60000), ...(f.mimeType.endsWith('spreadsheet') ? {note: 'Only the first sheet is included.'} : {})};
  },
  async create_file(a) {
    const ct = a.contentMimeType || (a.textContent ? 'text/plain' : '');
    const target = /^text\/(html|plain|markdown)/.test(ct) ? 'application/vnd.google-apps.document' : ct === 'text/csv' ? 'application/vnd.google-apps.spreadsheet' : (!a.textContent ? 'application/vnd.google-apps.document' : undefined);
    const meta = {name: a.title, ...(a.parentId ? {parents: [a.parentId]} : {}), ...(target ? {mimeType: target} : {})};
    let f;
    if (!a.textContent) f = await g(`${DR}/files?fields=id,name,mimeType,webViewLink`, {json: meta});
    else {
      const b = 'ensemble' + crypto.randomBytes(8).toString('hex');
      const body = `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: ${ct}; charset=UTF-8\r\n\r\n${a.textContent}\r\n--${b}--`;
      f = await g('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,webViewLink', {method: 'POST', headers: {'content-type': `multipart/related; boundary=${b}`}, body});
    }
    return fileView(f);
  },
};
const docs = {
  async read_doc(a) {
    const d = await g(`https://docs.googleapis.com/v1/documents/${encodeURIComponent(a.documentId)}`);
    const paragraphs = []; let total = 0, endIndex = 1;
    for (const el of d.body?.content || []) {
      endIndex = el.endIndex || endIndex;
      if (!el.paragraph) { if (el.table) paragraphs.push({startIndex: el.startIndex, text: '[table]'}); continue; }
      const text = (el.paragraph.elements || []).map(x => x.textRun?.content || '').join('');
      if (!text.trim() || total > 60000) continue;
      total += text.length;
      paragraphs.push({startIndex: el.startIndex, style: el.paragraph.paragraphStyle?.namedStyleType, text: text.replace(/\n$/, '')});
    }
    return {documentId: d.documentId, title: d.title, endIndex, viewUrl: `https://docs.google.com/document/d/${d.documentId}/edit`, paragraphs};
  },
  async update_doc(a) {
    const r = await g(`https://docs.googleapis.com/v1/documents/${encodeURIComponent(a.documentId)}:batchUpdate`, {json: {requests: a.requests || [], ...(a.writeControl ? {writeControl: a.writeControl} : {})}});
    return {documentId: r.documentId, applied: (r.replies || []).length, viewUrl: `https://docs.google.com/document/d/${r.documentId}/edit`};
  },
};
const SH = 'https://sheets.googleapis.com/v4/spreadsheets';
const sheets = {
  async get_spreadsheet(a) {
    const r = await g(`${SH}/${encodeURIComponent(a.spreadsheetId)}?${qs({fields: 'spreadsheetId,properties.title,sheets.properties,spreadsheetUrl'})}`);
    return {spreadsheetId: r.spreadsheetId, title: r.properties?.title, viewUrl: r.spreadsheetUrl, sheets: (r.sheets || []).map(s => ({sheetId: s.properties.sheetId, title: s.properties.title, rows: s.properties.gridProperties?.rowCount, columns: s.properties.gridProperties?.columnCount}))};
  },
  async get_values(a) { const r = await g(`${SH}/${encodeURIComponent(a.spreadsheetId)}/values/${encodeURIComponent(a.range)}`); return {range: r.range, values: (r.values || []).slice(0, 500)}; },
  async append_values(a) { const r = await g(`${SH}/${encodeURIComponent(a.spreadsheetId)}/values/${encodeURIComponent(a.range)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`, {json: {values: a.values || []}}); return {updatedRange: r.updates?.updatedRange, updatedRows: r.updates?.updatedRows, viewUrl: `https://docs.google.com/spreadsheets/d/${a.spreadsheetId}`}; },
};
const SERVERS = {'Gmail': gmail, 'Google Calendar': calendar, 'Google Drive': drive, 'Google Docs': docs, 'Google Sheets': sheets};

/* ---------- routes ---------- */
const MIME = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon'};
async function route(req, res) {
  const url = new URL(req.url, BASE_URL);
  const p = url.pathname;
  // Other websites must not drive this server from your browser: only accept
  // its own host names (no DNS rebinding), its own origin, and JSON bodies
  // (which a cross-site form can't send without a CORS preflight).
  if (!HOSTS.has(String(req.headers.host || '').toLowerCase())) return fail(res, 421, 'bad_host', 'Unexpected Host header.');
  const origin = req.headers.origin;
  if (origin && origin !== 'null' && !ORIGINS.has(origin.toLowerCase())) return fail(res, 403, 'bad_origin', 'Requests from other websites are refused.');
  if (req.method === 'POST' && !/^application\/json\b/i.test(req.headers['content-type'] || '')) return fail(res, 415, 'bad_request', 'Send JSON.');
  const authed = !ACCESS_TOKEN || safeEq(req.headers['x-access-token'], ACCESS_TOKEN) || safeEq(url.searchParams.get('t'), ACCESS_TOKEN);
  if (!authed && ((p.startsWith('/api/') && p !== '/api/health') || (p.startsWith('/auth/') && p !== '/auth/google/callback'))) return fail(res, 401, 'unauthorized', 'This server needs its access token. Open the app with ?t=YOUR_TOKEN once.');
  if (p === '/api/health') {
    if (!authed) return send(res, 200, {standalone: true, needsToken: true, authed: false});
    const [ollama, lmstudio] = await Promise.all([probeLocal(PROVIDERS.ollama.base), probeLocal(PROVIDERS.lmstudio.base)]);
    return send(res, 200, {standalone: true, google: {configured: googleConfigured(), connected: !!token, email: token?.email || ''}, serverKeys: Object.fromEntries(Object.entries(PROVIDERS).filter(([, v]) => v.env).map(([k, v]) => [k, !!process.env[v.env]])), local: {ollama, lmstudio}, customUrls: ALLOW_CUSTOM_URL, needsToken: !!ACCESS_TOKEN, authed: true});
  }
  if (p === '/api/llm' && req.method === 'POST') {
    const b = await readBody(req);
    try { return send(res, 200, await chat(b)); }
    catch (e) { if (e.code === 'needs_reauth' || e.status === 401 || e.status === 403) throw new ApiError(502, 'upstream_error', `The service refused the API key or model (${e.message}).`); if (e.code === 'upstream_error') e.status = 502; throw e; }
  }
  if (p === '/api/models' && req.method === 'POST') { const b = await readBody(req); try { return send(res, 200, {models: await listModels(b.profile)}); } catch (e) { if (e.status === 401 || e.status === 403) throw new ApiError(502, 'upstream_error', `The service refused the API key (${e.message}).`); throw e; } }
  if (p === '/api/google/call' && req.method === 'POST') {
    const b = await readBody(req);
    const srv = SERVERS[b.server], fn = srv && Object.prototype.hasOwnProperty.call(srv, b.tool) ? srv[b.tool] : null;
    if (!fn) return fail(res, 400, 'not_in_manifest', `${b.server} has no tool ${b.tool} here.`);
    const tz = typeof b.tz === 'string' && b.tz.length < 64 ? b.tz : 'UTC';
    try { Intl.DateTimeFormat('en-US', {timeZone: tz}); } catch (e) { return fail(res, 400, 'bad_request', 'Unknown time zone.'); }
    try { return send(res, 200, {result: await fn(b.args || {}, tz)}); }
    catch (e) { const st = e.status || 500; return fail(res, st, st === 401 ? (e.code === 'server_not_connected' ? 'server_not_connected' : 'needs_reauth') : st === 504 || st === 502 ? 'server_unavailable' : 'tool_error', e.message); }
  }
  if (p === '/auth/google') {
    if (!googleConfigured()) return send(res, 400, 'Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env first. See README.md.', 'text/plain; charset=utf-8');
    const state = crypto.randomBytes(16).toString('hex'); states.set(state, Date.now());
    res.writeHead(302, {Location: 'https://accounts.google.com/o/oauth2/v2/auth?' + qs({client_id: process.env.GOOGLE_CLIENT_ID, redirect_uri: `${BASE_URL}/auth/google/callback`, response_type: 'code', scope: SCOPES.join(' '), access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state})});
    return res.end();
  }
  if (p === '/auth/google/callback') {
    const state = url.searchParams.get('state'), code = url.searchParams.get('code');
    if (!state || !states.has(state) || Date.now() - states.get(state) > 600000) return send(res, 400, 'This sign-in link expired. Go back to Ensemble and try again.', 'text/plain; charset=utf-8');
    states.delete(state);
    if (!code) return send(res, 400, `Google sign-in was cancelled${url.searchParams.get('error') ? ': ' + url.searchParams.get('error') : ''}.`, 'text/plain; charset=utf-8');
    const t = await fetchJSON('https://oauth2.googleapis.com/token', {method: 'POST', headers: {'content-type': 'application/x-www-form-urlencoded'}, body: new URLSearchParams({code, client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, redirect_uri: `${BASE_URL}/auth/google/callback`, grant_type: 'authorization_code'})}, 15000);
    saveToken({access_token: t.access_token, refresh_token: t.refresh_token, expires_at: Date.now() + (t.expires_in || 3600) * 1000, scope: t.scope});
    meEmail = '';
    try { saveToken({...token, email: await me()}); } catch (e) {}
    res.writeHead(302, {Location: '/#apps'}); return res.end();
  }
  if (p === '/auth/google/logout' && req.method === 'POST') {
    if (token?.refresh_token) fetch('https://oauth2.googleapis.com/revoke?' + qs({token: token.refresh_token}), {method: 'POST'}).catch(() => {});
    saveToken(null); meEmail = '';
    return send(res, 200, {ok: true});
  }
  if (req.method === 'GET' && (p === '/' || p === '/index.html')) return send(res, 200, fs.readFileSync(path.join(ROOT, 'index.html')), MIME['.html']);
  return fail(res, 404, 'not_found', 'Not found');
}

http.createServer((req, res) => {
  route(req, res).catch(e => { if (!res.headersSent) fail(res, e.status || 500, e.code || 'error', e.message || 'Server error'); });
}).listen(PORT, HOST, () => {
  console.log(`Ensemble is running at ${BASE_URL}`);
  if (!googleConfigured()) console.log('Google is not configured yet: add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to .env (see README.md).');
  if (!LOOPBACK && !ACCESS_TOKEN) console.log('Warning: listening beyond this computer with no ACCESS_TOKEN set. Anyone who can reach it can use your Google account and model keys.');
});
