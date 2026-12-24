import { GeminiError } from './gemini.js';

// Soniox, an optional paid service for live listening. The user's own key goes only to Soniox.
// https://docs.soniox.com/api-reference/stt/websocket-api
const URL_LIVE = 'wss://stt-rt.soniox.com/transcribe-websocket';
const MODEL = 'stt-rt-v6';
const PAUSE = 1500; // milliseconds without words that end a line
const DRAIN = 8000; // longest wait for the last words

const MESSAGES = {
  key: 'Soniox did not accept the key. Check it in Settings.',
  money: 'The Soniox balance or monthly limit is used up. Top it up at console.soniox.com.',
  busy: 'Soniox is busy or a limit was reached.',
  offline: 'Could not reach Soniox.',
};
const kindOf = (code) => code === 401 || code === 403 ? 'key' : code === 402 ? 'money' : code === 429 || code === 408 || code >= 500 ? 'busy' : 'other';
export const sonioxError = (kind, detail = '') => Object.assign(new GeminiError('other', MESSAGES[kind] || `Soniox reported a problem: ${detail}`), { kind, detail });

// The key travels in the connection's protocol list, which allows only these characters.
export const sonioxKeyLooksRight = (key) => /^[\w.~+-]{20,256}$/.test(key);

// Has the same shape as the Google connection in live.js.
export class SonioxConnection {
  constructor(key, on) {
    this.on = on;
    this.ready = false;
    this.closing = false;
    this.leaving = false;
    this.seconds = 0;
    this.born = performance.now();
    this.limits = { prepare: 285 * 60, force: 295 * 60 }; // Soniox ends a session after 300 minutes
    this.interim = ''; // everything heard but not yet passed on
    this.said = ''; // the confirmed part of it
    this.saidUntil = 0;
    this.sentAt = 0;
    this.error = null;
    this.ws = new WebSocket(URL_LIVE, ['soniox-api-key', key]);
    this.ws.onopen = () => {
      this.send(JSON.stringify({ model: MODEL, audio_format: 'pcm_s16le', sample_rate: 16000, num_channels: 1 }));
      this.send('{"type":"ping","id":1}'); // answered once the session has really started
    };
    this.ws.onmessage = ({ data }) => this.receive(JSON.parse(data));
    this.ws.onclose = (e) => {
      this.ready = false;
      clearTimeout(this.timer);
      clearInterval(this.pinger);
      this.on.close?.(this, { code: e.code, reason: this.error?.detail || e.reason, error: this.error || sonioxError('offline', e.reason) });
    };
    this.timer = setTimeout(() => { if (!this.ready) this.ws.close(); }, 15000);
    // Soniox ends a session that hears nothing for 20 seconds.
    this.pinger = setInterval(() => {
      if (this.ready && !this.closing && performance.now() - this.sentAt > 4000) this.send('{"type":"ping","id":2}');
    }, 5000);
  }

  get age() { return this.leaving ? Infinity : Math.max(this.seconds, (performance.now() - this.born) / 1000); }

  send(data) {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    this.sentAt = performance.now();
    this.ws.send(data);
  }

  receive(msg) {
    if (msg.type === 'pong') {
      if (!this.ready && !this.closing) { this.ready = true; this.on.ready?.(this); }
      return;
    }
    this.on.message?.(this, msg);
    if (msg.error_code) { this.error = sonioxError(kindOf(msg.error_code), `${msg.error_code} ${msg.error_type || ''}: ${msg.error_message || ''}`); return; }
    let guess = '';
    for (const token of msg.tokens || []) {
      if (/^<\w+>$/.test(token.text)) continue; // control marks such as <fin>
      if (!token.is_final) { guess += token.text; continue; }
      if (this.lineEnds(token)) this.passOn();
      this.said += token.text;
      this.saidUntil = token.end_ms ?? this.saidUntil;
    }
    if (msg.finished || (!guess.trim() && msg.total_audio_proc_ms - this.saidUntil > PAUSE)) this.passOn();
    const heard = (this.said + guess).trim();
    // Only a change counts: the same words repeated during silence are not new speech.
    if (heard !== this.interim) { this.interim = heard; if (heard) this.on.interim?.(this, heard); }
  }

  // Words arrive one by one; the transcript needs lines.
  lineEnds(token) {
    const said = this.said.trim();
    if (!said) return false;
    if (token.start_ms - this.saidUntil > PAUSE || said.length > 400) return true;
    if (/[。！？]$/.test(said)) return said.length >= 20;
    if (!/^\s/.test(token.text)) return false; // inside a word, or a number such as 3.5
    return said.length > 240 || (said.length >= 60 && /[.?!।؟۔]["'”’)]?$/.test(said));
  }

  passOn() {
    const text = this.said.trim();
    this.said = '';
    this.interim = '';
    if (text) this.on.final?.(this, text);
  }

  audio(pcm) {
    if (this.ws.readyState !== WebSocket.OPEN) return; // closing: the reconnect takes over
    this.seconds += 0.1;
    this.send(pcm);
  }

  finish() {
    if (this.closing) return;
    this.closing = true;
    if (this.ready && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(''); // an empty message asks for the last words; Soniox then closes the session
      setTimeout(() => this.ws.close(), DRAIN);
    } else this.ws.close();
  }
}

// Resolves when Soniox accepts a session; used by the check in Settings.
export const testSoniox = (key) => new Promise((resolve, reject) => {
  const c = new SonioxConnection(key, {
    ready: () => { c.finish(); resolve(); },
    close: (_, e) => reject(e.error),
  });
});
