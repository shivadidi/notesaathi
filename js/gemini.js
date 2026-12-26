import { CONFIG } from './config.js';

// Central model IDs and API routing. A configured same-origin proxy handles credentials server-side.
export const MODELS = {
  live: 'gemini-transcribe-live-1',
  interpret: 'gemini-4-live-translate',
  transcribe: 'gemini-transcribe-1',
  fast: 'gemini-3.5-flash-lite',
  best: 'gemini-3.8-flash',
};
export const PROVIDERS = Object.freeze({ GEMINI: 'gemini', PROXY: 'proxy' });

const HOST = 'https://generativelanguage.googleapis.com';
const proxyBase = (base = CONFIG.proxyBase) => String(base || '').replace(/\/$/, '');
const apiUrl = (path, base = CONFIG.proxyBase) => base ? `${proxyBase(base)}${path}` : `${HOST}${path}`;
const apiHeaders = (key, base = CONFIG.proxyBase, extra = {}) => ({
  ...(base ? {} : { 'x-goog-api-key': key }), ...extra,
});
export const liveUrl = (key, base = CONFIG.proxyBase) => {
  if (!base) return `${HOST.replace('https', 'wss')}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(key)}`;
  const endpoint = new URL(proxyBase(base), location.origin);
  const protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${endpoint.host}${endpoint.pathname.replace(/\/$/, '')}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`;
};

const MESSAGES = {
  key: 'Google did not accept the Gemini key. Check it in Settings.',
  daily: 'Today’s free limit is used up. It resets at midnight Pacific time. Your work so far is saved.',
  minute: 'Google’s free per-minute limit was reached. Wait a minute and try again.',
  busy: 'Google’s service is busy. Try again in a few minutes.',
  offline: 'Could not reach Google. Check the internet connection.',
  blocked: 'Google declined to process this content.',
};

export class GeminiError extends Error {
  constructor(kind, detail = '', retryAfter = 0) {
    super(MESSAGES[kind] || detail || 'Something went wrong with the Gemini service.');
    Object.assign(this, { kind, detail, retryAfter });
  }
}

export function classify(status, text) {
  if (/API_KEY_INVALID|API key not valid|API key expired|reported as leaked/i.test(text) || status === 401) return 'key';
  if (status === 429 || /quota|RESOURCE_EXHAUSTED/i.test(text)) return /PerDay|per day|daily/i.test(text) ? 'daily' : 'minute';
  if (status >= 500) return 'busy';
  return 'other';
}

export const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const stop = () => { clearTimeout(timer); reject(signal.reason); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
  signal?.addEventListener('abort', stop, { once: true });
});

async function send(url, options) {
  let res;
  try { res = await fetch(url, options); }
  catch (e) {
    if (options.signal?.aborted) throw options.signal.reason;
    throw new GeminiError('offline', e.message);
  }
  if (res.ok) return res;
  const body = await res.text();
  let detail = body.slice(0, 400);
  try { const j = JSON.parse(body); detail = (Array.isArray(j) ? j[0] : j).error.message; } catch { /* not JSON */ }
  const delay = Number(/"retryDelay":\s*"([\d.]+)s"/.exec(body)?.[1] || 0);
  const error = new GeminiError(classify(res.status, body), detail, delay);
  error.status = res.status;
  throw error;
}

const RETRYABLE = new Set(['minute', 'busy', 'offline']);

// Why a request is being retried, for the status line.
export const waitReason = (e) => ({ offline: 'No internet', busy: 'Google is busy' }[e?.kind] || 'Free limit reached');

async function withRetry(work, { signal, onWait, tries = 4 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try { return await work(); }
    catch (e) {
      if (!RETRYABLE.has(e.kind) || attempt >= tries || (e.slow && tries < 4)) throw e;
      const seconds = Math.ceil(e.retryAfter || (e.kind === 'minute' ? 30 : Math.min(60, 3 * 2 ** attempt))) + 1;
      onWait?.(seconds, e);
      await sleep(seconds * 1000, signal);
    }
  }
}

export function readText(data) {
  const items = data.steps
    ? data.steps.filter((s) => s.type === 'model_output').flatMap((s) => s.content || [])
    : data.outputs || [];
  return items.filter((c) => c.type === 'text').map((c) => c.text).join('').trim();
}

// Google sometimes accepts a request and never answers it. Each request gets a time limit that
// grows with its length, so the app tries again instead of waiting for ever.
function timeLimit(input) {
  if (input.some((x) => x.type !== 'text')) return 8 * 60;
  const letters = input.reduce((n, x) => n + x.text.length, 0);
  return Math.min(240, 30 + letters / 600);
}

async function within(seconds, signal, work) {
  if (signal?.aborted) throw signal.reason;
  const control = new AbortController();
  const started = Date.now();
  const stop = () => control.abort(signal.reason);
  signal?.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(() => {
    const late = new GeminiError('busy', 'No answer in time.');
    late.slow = true;
    control.abort(late);
  }, seconds * 1000);
  try { return await work(control.signal); }
  catch (e) {
    const error = control.signal.aborted ? control.signal.reason : e;
    if (error?.kind === 'busy' && Date.now() - started > 12000) error.slow = true; // askBest then moves to the lighter model at once
    throw error;
  }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', stop); }
}

// input: an array of {type:'text'|'audio'|'video', ...}. Returns the answer text.
export async function ask({ key, model, system, input, config, signal, onWait, tries }) {
  const body = { model, input, store: false };
  if (system) body.system_instruction = system;
  if (config) body.generation_config = config;
  const data = await withRetry(() => within(timeLimit(input), signal, async (limited) => (await send(apiUrl('/v1beta/interactions'), {
    method: 'POST',
    headers: apiHeaders(key, CONFIG.proxyBase, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
    signal: limited,
  })).json()), { signal, onWait, tries });
  const text = readText(data);
  if (!text && data.status && data.status !== 'completed') throw new GeminiError('blocked', data.status);
  return { text, complete: !data.status || data.status === 'completed' };
}

// Tries the better model first and uses the lighter one when its free limit is reached.
export async function askBest(options) {
  try { return { ...(await ask({ ...options, model: MODELS.best, tries: 2 })), model: MODELS.best }; }
  catch (e) {
    if (!['daily', 'minute', 'busy'].includes(e.kind) && e.status !== 404) throw e;
    return { ...(await ask({ ...options, model: MODELS.fast })), model: MODELS.fast };
  }
}

export async function upload({ key, blob, mime, signal, onWait }) {
  const file = await withRetry(async () => {
    const start = await send(apiUrl('/upload/v1beta/files'), {
      method: 'POST',
      headers: {
        ...apiHeaders(key),
        'Content-Type': 'application/json',
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': String(blob.size),
        'X-Goog-Upload-Header-Content-Type': mime,
      },
      body: JSON.stringify({ file: { display_name: 'recording' } }),
      signal,
    });
    const target = start.headers.get('x-goog-upload-url');
    if (!target) throw new GeminiError('other', 'Google did not return an upload address to the browser.');
    const done = await send(target, {
      method: 'POST',
      headers: { 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' },
      body: blob,
      signal,
    });
    return (await done.json()).file;
  }, { signal, onWait });

  let info = file;
  for (let i = 0; info.state === 'PROCESSING'; i++) {
    if (i > 150) throw new GeminiError('busy');
    await sleep(2000, signal);
    info = await (await send(apiUrl(`/v1beta/${file.name}`), { headers: apiHeaders(key), signal })).json();
  }
  if (info.state === 'FAILED') throw new GeminiError('other', 'Google could not read this file.');
  return { name: file.name, uri: file.uri, mime };
}

// Uploaded files expire after 48 hours anyway, so a failed delete is not an error.
export const removeUpload = (key, name) =>
  fetch(apiUrl(`/v1beta/${name}`), { method: 'DELETE', headers: apiHeaders(key) }).catch(() => {});

export async function checkKey(key) {
  const res = await send(apiUrl('/v1beta/models?pageSize=1000'), { headers: apiHeaders(key) });
  return ((await res.json()).models || []).map((m) => m.name.replace('models/', ''));
}
