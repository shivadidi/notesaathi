import { microphoneReady } from './extension.js';
import { MODELS, liveUrl, classify, GeminiError } from './gemini.js';
import { SonioxConnection } from './soniox.js';

// Google ends a live session after 10 minutes, so the next one is opened early.
// The switch waits for a pause in speech. If there is none, both sessions hear
// the same two seconds and the repeated words are removed.
export const TIMING = {
  prepare: 8.5 * 60, force: 9.25 * 60, overlap: 2, drain: 5,
  recorderPart: 30 * 60, recorderSlice: 5000, maxQueue: 1200,
};
const QUIET = 0.008;
const STUCK = 40; // seconds of sound without a single word before a new session is tried

const base64 = (buffer) => {
  const bytes = new Uint8Array(buffer);
  let s = '';
  for (let i = 0; i < bytes.length; i += 1024) s += String.fromCharCode(...bytes.subarray(i, i + 1024));
  return btoa(s);
};

// Works on characters, not words, so it also suits scripts without spaces.
export function removeRepeat(before, after) {
  const plain = (text) => {
    const chars = [];
    const ends = [];
    let at = 0;
    for (const c of text) {
      at += c.length;
      if (/[\p{L}\p{N}\p{M}]/u.test(c)) { chars.push(c.toLowerCase()); ends.push(at); }
    }
    return { chars, ends };
  };
  const a = plain(before).chars;
  const b = plain(after);
  for (let n = Math.min(80, a.length, b.chars.length); n >= 4; n--) {
    if (a.slice(-n).join('') === b.chars.slice(0, n).join('')) {
      return after.slice(b.ends[n - 1]).replace(/^[^\p{L}\p{N}\p{M}]+/u, '');
    }
  }
  return after;
}

const wordList = (text) => text.toLocaleLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim().split(' ');
// Is this the same sentence, only longer or heard better?
function goesOn(before, now) {
  const a = wordList(before), b = wordList(now);
  const n = Math.min(a.length, b.length, 4);
  const same = a.slice(0, n).filter((w) => b.slice(0, n + 1).includes(w)).length;
  return same * 2 >= n && b.length >= a.length * 0.6;
}
// Google may write a sentence in Latin letters once and in an Indian script the next time ("bikri",
// "बिक्री"). To compare them, each word is reduced to its consonants, which both ways of writing share.
// The Indian scripts have the same order of letters in Unicode, so one table serves them all.
const INDIC = /[\u0900-\u0d7f]/;
const CONSONANTS = 'kkggnCCjjnttddnttddnnppbbmyrrlllvsssh';
const NUKTA = 'kkgjddpy';
function bones(word) {
  let out = '';
  if (INDIC.test(word)) {
    for (const c of word.normalize('NFC')) {
      const n = (c.codePointAt(0) - 0x900) % 0x80;
      if (c.codePointAt(0) < 0x900) out += c;
      else if (n >= 0x15 && n <= 0x39) out += CONSONANTS[n - 0x15];
      else if (n === 1 || n === 2) out += 'n';
      else if (n >= 0x58 && n <= 0x5f) out += NUKTA[n - 0x58];
      else if (n >= 0x66 && n <= 0x6f) out += n - 0x66;
    }
  } else {
    out = word.replace(/ch/g, 'C').replace(/c/g, 'k').replace(/ph|f/g, 'p').replace(/([kgjtdbs])h/g, '$1').replace(/x/g, 'ks').replace(/w/g, 'v').replace(/z/g, 'j').replace(/q/g, 'k').replace(/[aeiou]/g, '');
  }
  return out.replace(/[hy]/g, '').replace(/(\D)\1+/g, '$1');
}
const boneList = (text) => wordList(text).map(bones).filter((w) => w.length > 1 || /\d/.test(w));
const mixed = (one, two) => INDIC.test(one) !== INDIC.test(two) || (INDIC.test(one) && /[a-z]{3}/i.test(one + two));

// Are most of these words already in the confirmed sentence?
export function within(words, sentence, share = 0.6) {
  const a = wordList(words), b = new Set(wordList(sentence));
  if (a.filter((w) => b.has(w)).length >= a.length * share) return true;
  if (!mixed(words, sentence)) return false;
  const c = boneList(words), d = new Set(boneList(sentence));
  return c.length >= 3 && c.filter((w) => d.has(w)).length >= c.length * share;
}
// Google writes "six" once and "6" the next time.
const SMALL = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
const figures = (text) => wordList(text).map((w) => (SMALL.includes(w) ? `${SMALL.indexOf(w)}` : w));
// Was this sentence written a moment ago? "Item 7 costs 500 a month" is not "Item 6 costs 500 a month":
// a number or name that was not said before makes it a new one. Writing one twice does less harm than losing one.
export function saidAgain(text, recent) {
  text = figures(text).join(' ');
  recent = figures(recent).join(' ');
  if (!within(text, recent, 0.9)) return false;
  const had = new Set(wordList(recent)), sounds = new Set([...had].map(bones)), cross = mixed(text, recent);
  return wordList(text).every((w) => had.has(w) || (bones(w).length > 1 && sounds.has(bones(w))) || (cross && !/\p{N}/u.test(w)));
}
// "Machine 9 needs a service every 6 months" is not a better hearing of "Machine 8 needs a service every 6
// months": the first number tells them apart. An unfinished "1" may grow into "18".
function otherNumbers(old, now) {
  const first = (text) => { const w = figures(text).find((x) => /^\p{N}/u.test(x)); return w && (bones(w) || w); };
  const a = first(old), b = first(now);
  return !!a && !!b && !b.startsWith(a);
}
// Unconfirmed words can begin with the end of the sentence before ("rupees for each Machine 5 needs...").
function withoutLeftover(text, recent) {
  // "cost is 300. Machine 3 needs...": the end of "the cost is 350 rupees for each visit", half heard.
  const [, piece, rest] = /^(.{1,60}?)[.?!।]\s+(\S.*)$/su.exec(text) || [];
  if (rest && wordList(piece).length <= 6 && within(piece, wordList(recent).slice(-12).join(' '))) return withoutLeftover(rest, recent);
  const end = ` ${wordList(recent).slice(-6).join(' ')} `, words = text.split(/\s+/);
  for (let n = Math.min(5, words.length); n >= 1; n--) {
    const start = ` ${wordList(words.slice(0, n).join(' ')).join(' ')} `;
    if (start.trim() && (n > 1 ? end.includes(start) : end.endsWith(start))) return words.slice(n).join(' ');
  }
  return text;
}
// Heard again from its beginning? A copy that starts in the middle can turn "18 lakh" into "12 lakh".
function fromStart(sentence, again) {
  const a = boneList(sentence).slice(0, 2), b = new Set(boneList(again).slice(0, 5));
  return !a.length || a.some((w) => b.has(w));
}
// How much of these words is in the sentence, from 0 to 1.
function share(words, sentence) {
  const a = figures(words).filter(Boolean), b = figures(sentence), had = new Set(b), cross = mixed(words, sentence);
  const sounds = new Set(b.map(bones));
  return a.length ? a.filter((w) => had.has(w) || (bones(w) && (cross || bones(w).length > 1) && sounds.has(bones(w)))).length / a.length : 0;
}
// Two pieces of one sentence: "on the 10th of" and "of January." share a word, however short.
function joined(a, b) {
  const more = removeRepeat(a, b);
  if (more !== b) return `${a} ${more}`.trim();
  const x = a.split(/\s+/), y = b.split(/\s+/), plain = (words) => wordList(words.join(' ')).join(' ');
  for (let n = Math.min(3, x.length, y.length); n; n--) {
    if (plain(x.slice(-n)) && plain(x.slice(-n)) === plain(y.slice(0, n))) return [...x, ...y.slice(n)].join(' ');
  }
  return `${a} ${b}`;
}
// Pieces of one or two words ("Rs.", "Okay.") stay with the sentence after them.
function sentences(text) {
  const out = [];
  for (const s of text.replace(/^[\s.,;:!?।]+/, '').split(/(?<=[.?!।])\s+/)) {
    if (out.length && wordList(out.at(-1)).length < 3) out[out.length - 1] += ` ${s}`; else if (s) out.push(s);
  }
  return out;
}
// Are these two hearings of the same sentence? 0 for no, otherwise the higher the surer.
function alike(old, now) {
  const x = share(now, old), y = share(old, now), a = figures(old), b = figures(now);
  const long = Math.min(a.length, b.length) / Math.max(a.length, b.length);
  if (x < 0.6 && y < 0.6 && !(mixed(old, now) && x >= 0.3 && y >= 0.3 && long >= 0.6)) return 0;
  if (fromStart(old, now)) {
    // "Machine 6 needs..." and "Machine 5 needs...", "Ravi will send..." and "Asha will send..." are two.
    if (otherNumbers(old, now)) return 0;
    if (!mixed(old, now) && !share(a[0], now) && (x < 1 || !share(b[0], old))) return 0;
  } else if (b.slice(1).some((w) => /^\p{N}/u.test(w) && !a.some((o) => (bones(w) || w).startsWith(bones(o) || o)))) return 0;
  return x + y;
}
// Did the whole old sentence come back? A finished one only when its last words did.
const finished = (text) => /[.?!।]$/.test(text);
function isWhole(old, now) {
  if (!finished(old)) return share(old, now) >= 0.6;
  const end = wordList(old).slice(-3);
  return share(old, now) >= 0.5 && share(end.join(' '), now) >= 0.6 && (mixed(old, now) || ` ${figures(now).join(' ')} `.includes(` ${figures(old).slice(-2).join(' ')} `));
}

class Connection {
  constructor(key, on) {
    this.on = on;
    this.ready = false;
    this.closing = false;
    this.seconds = 0;
    this.born = performance.now();
    this.leaving = false;
    this.interim = '';
    this.unsure = []; // heard and shown, but not confirmed
    this.steady = 0;
    this.from = 0;
    this.tail = []; // sound since the last confirmed sentence, sent again if the connection breaks
    this.burst = 0; // how much of it was sent all at once after a break, in tenths of a second
    this.ws = new WebSocket(liveUrl(key));
    this.ws.binaryType = 'arraybuffer';
    this.ws.onopen = () => this.ws.send(JSON.stringify({
      setup: {
        model: `models/${MODELS.live}`,
        generationConfig: { responseModalities: ['TEXT'] },
        inputAudioTranscription: { languageCodes: [] },
      },
    }));
    this.ws.onmessage = ({ data }) => {
      const msg = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data));
      this.on.message?.(this, msg);
      if (msg.setupComplete) { this.ready = true; this.on.ready?.(this); }
      if (msg.goAway) this.leaving = true; // Google is about to close this session
      const content = msg.serverContent;
      if (content?.interimInputTranscription) this.guess(content.interimInputTranscription.text || '');
      if (content?.inputTranscription?.text) this.confirm(content.inputTranscription.text.trim());
    };
    this.ws.onclose = (e) => { this.ready = false; clearTimeout(this.timer); this.on.close?.(this, e); };
    this.timer = setTimeout(() => { if (!this.ready) this.ws.close(); }, 15000);
  }

  // Google sometimes shows a sentence, begins the next one and never confirms the first. In a test
  // meeting the sales figure was lost that way. Such words are kept and passed on in their place.
  guess(text) {
    const before = this.interim;
    if (before && text.trim() && !goesOn(before, text)) {
      if (this.steady >= 5 && !/[\n`*]/.test(before)) this.unsure.push({ text: before.trim(), from: this.from });
      this.steady = 0;
      this.from = this.seconds;
    }
    if (!before) { this.steady = 0; this.from = this.seconds; }
    this.steady++;
    this.interim = text;
    this.on.interim?.(this, this.words());
  }

  // Everything heard but not yet confirmed, without words that the last sentence repeats.
  words() {
    return [...this.unsure.map((u) => u.text).filter((t) => !within(t, this.interim)), this.interim.trim()].join(' ').trim();
  }

  confirm(text) {
    for (const u of this.unsure.splice(0)) if (!within(u.text, text)) this.on.final?.(this, u.text, this.seconds - u.from);
    this.on.final?.(this, text, this.interim ? this.seconds - this.from : undefined);
    this.interim = '';
    // The next sentence may have begun already, so the last two seconds stay. Sound that was sent all at
    // once is still being worked through: only as much is let go as these words can have taken (at least
    // 0.3 seconds each). Letting all of it go lost whole sentences when the connection broke again.
    if (this.burst > 20) {
      const said = Math.min(wordList(text).length * 3, Math.max(0, this.tail.length - 20));
      this.tail.splice(0, said);
      this.burst -= said;
    } else this.tail = this.tail.slice(-20);
  }

  // Google's 10-minute limit runs on the clock, also while paused, so count whichever is more.
  get age() { return this.leaving ? Infinity : Math.max(this.seconds, (performance.now() - this.born) / 1000); }

  audio(pcm) {
    this.tail.push(pcm);
    if (this.tail.length > 400) this.tail.shift();
    if (this.ws.readyState !== WebSocket.OPEN) return; // closing: the reconnect takes over
    this.seconds += 0.1;
    this.ws.send(JSON.stringify({ realtimeInput: { audio: { data: base64(pcm), mimeType: 'audio/pcm;rate=16000' } } }));
  }

  finish() {
    if (this.closing) return;
    this.closing = true;
    if (this.ready && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
      setTimeout(() => this.ws.close(), TIMING.drain * 1000);
    } else this.ws.close();
  }
}

// Resolves when Google accepts a live session; used by the check in Settings.
export const testLive = (key) => new Promise((resolve, reject) => {
  const c = new Connection(key, {
    ready: () => { c.finish(); resolve(); },
    close: (_, e) => reject(new GeminiError(e.reason ? classify(0, e.reason) : 'offline', e.reason)),
  });
});

// Events: segment {t, text}, interim {text}, level {level}, state {state, message},
// recording {part, seq, blob}, ended.
export class LiveCapture extends EventTarget {
  // focus: keep to the main speaker (filters, turning down other sound). Used for the microphone.
  // soniox: the user's Soniox key, when that service was chosen for live listening.
  constructor(key, { focus = false, recording = true, soniox = '' } = {}) {
    super();
    this.key = key;
    this.soniox = soniox;
    this.focus = focus;
    this.recordingEnabled = recording;
    this.elapsed = 0;
    this.paused = false;
    this.stopped = false;
    this.queue = [];
    this.lostAudio = false;
    this.current = null;
    this.next = null;
    this.draining = null;
    this.held = [];
    this.recentText = '';
    this.trimNext = false;
    this.replayed = null; // when sound was last sent again
    this.pending = null; // words shown when a connection broke, until its sound is heard again
    this.segmentStart = null;
    this.retries = 0;
    this.overlapLeft = 0;
    this.quiet = 0;
    this.wordless = 0; // seconds of sound since the last word
    this.renewed = 0;
    this.hint = '';
    // What the connection did, shown under "Connection details" and kept with the note.
    this.diag = { sessions: 0, messages: 0, words: 0, closes: [], last: '' };
    this.clock = 0; // real seconds of listening before the current stretch
    this.since = 0; // when the current stretch began
  }

  // Seconds of sound that never arrived, from comparing the real clock with the sound received.
  get missing() { return this.clock + (this.since ? (performance.now() - this.since) / 1000 : 0) - this.elapsed; }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  static async openMicrophone(focus = false, micId = '') {
    await microphoneReady();
    // Noise suppression and voice isolation are made for calls: they erase voices that are not
    // close to the microphone, such as a trainer across the room or a video on a loudspeaker,
    // and leave only noise. Google's model copes with a noisy room far better than with that.
    const audio = { echoCancellation: false, noiseSuppression: focus, autoGainControl: true, channelCount: 1 };
    if (navigator.mediaDevices.getSupportedConstraints?.().voiceIsolation) audio.voiceIsolation = false;
    // The chosen microphone, if it is still there; otherwise the device's usual one.
    if (micId) {
      try { return await navigator.mediaDevices.getUserMedia({ audio: { ...audio, deviceId: { exact: micId } } }); }
      catch (e) { if (e.name !== 'OverconstrainedError' && e.name !== 'NotFoundError') throw e; }
    }
    return navigator.mediaDevices.getUserMedia({ audio });
  }

  static async openComputerSound() {
    // A tab (YouTube, a Zoom or Meet recording in the browser) or the whole screen with the
    // computer's sound (the Zoom or Teams app). The sound is taken before it reaches the
    // speakers or earphones, so it works whatever the user listens with. The app's own tab is
    // left out of the list, and the sound keeps playing for the user.
    const stream = await navigator.mediaDevices.getDisplayMedia({
      // Browsers insist on a picture too. It is never used, so ask for as little as possible.
      video: { displaySurface: 'browser', frameRate: 1 },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false },
      systemAudio: 'include', selfBrowserSurface: 'exclude', surfaceSwitching: 'include',
    });
    if (!stream.getAudioTracks().length) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error('No sound was shared. Try again: pick the Chrome tab with the video and turn on “Also share tab audio”, or pick Entire screen and turn on “Also share system audio”.');
    }
    return stream;
  }

  // extra: a second sound to mix in, such as the user's microphone together with a shared
  // Meet or Zoom tab, so that their own voice is in the notes too.
  async start(stream, extra = null) {
    this.stream = stream;
    this.extra = extra;
    this.sound = new MediaStream(stream.getAudioTracks());
    // The default setting aims for the shortest delay (10 ms) and drops sound whenever the device
    // is busy: in a test it lost 10 of 56 seconds. Notes do not need a short delay, so ask for a
    // fifth of a second, which lost nothing under the same load.
    this.context = new AudioContext({ latencyHint: 0.2 });
    await this.context.audioWorklet.addModule(new URL('./audio-worklet.js', import.meta.url));
    await this.context.resume();
    this.resumeContext = () => {
      if (!this.stopped && this.context?.state !== 'running') this.context?.resume().catch(() => {});
    };
    document.addEventListener('visibilitychange', this.resumeContext);
    window.addEventListener('focus', this.resumeContext);
    this.input = this.context.createMediaStreamSource(this.sound);
    let chain = this.input;
    if (extra?.getAudioTracks().length) {
      const mix = this.context.createGain();
      this.input.connect(mix);
      this.extraInput = this.context.createMediaStreamSource(new MediaStream(extra.getAudioTracks()));
      this.extraInput.connect(mix);
      // The recording holds both, as heard.
      const both = this.context.createMediaStreamDestination();
      mix.connect(both);
      this.sound = both.stream;
      this.input = mix; // a later switch of source replaces the mix
      chain = mix;
    }
    if (this.focus) {
      // Speech sits between about 100 Hz and 7 kHz. Below is hum, fans, traffic and knocks on
      // the table; above is hiss. Neither carries words.
      const low = new BiquadFilterNode(this.context, { type: 'highpass', frequency: 100, Q: 0.7 });
      const high = new BiquadFilterNode(this.context, { type: 'lowpass', frequency: 7000, Q: 0.7 });
      chain.connect(low).connect(high);
      this.entry = low;
      chain = high;
      // The recording keeps the filtered sound but is never turned down, so no word can be lost from it.
      const toRecorder = this.context.createMediaStreamDestination();
      chain.connect(toRecorder);
      this.sound = toRecorder.stream;
    }
    this.node = new AudioWorkletNode(this.context, 'pcm-16k', { numberOfOutputs: 1, processorOptions: { focus: this.focus } });
    this.node.port.onmessage = ({ data }) => this.onAudio(data);
    this.entry ||= this.node;
    chain.connect(this.node).connect(this.context.destination); // the node outputs silence
    this.context.onstatechange = () => {
      if (!this.stopped && this.context.state !== 'running') this.context.resume().catch(() => {});
    };
    this.onEnded = () => this.stop();
    stream.getTracks().forEach((t) => t.addEventListener('ended', this.onEnded));
    this.part = 0;
    if (this.recordingEnabled) this.startRecorder();
    this.connect();
  }

  // Listens to another source from now on (for example the computer's own sound instead of
  // a microphone that cannot hear it), keeping the same note, transcript and clock.
  async switchSource(stream) {
    const old = this.stream;
    this.stream = stream;
    const input = this.context.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
    this.input.disconnect();
    input.connect(this.entry);
    this.input = input;
    old.getTracks().forEach((t) => { t.removeEventListener('ended', this.onEnded); t.stop(); });
    this.extra?.getTracks().forEach((t) => t.stop());
    this.extra = null;
    stream.getTracks().forEach((t) => t.addEventListener('ended', this.onEnded));
    if (!this.focus && this.recordingEnabled) {
      await this.stopRecorder();
      this.sound = new MediaStream(stream.getAudioTracks());
      if (!this.stopped) this.startRecorder();
    }
    Object.assign(this, { quiet: 0, wordless: 0, renewed: 0 });
    // A fresh Google session, so that it does not stay tuned to the silence before.
    if (this.current?.ready) this.current.leaving = true;
    if (this.hint) { this.hint = ''; this.emit('state', { state: 'listening' }); }
  }

  // ---- local recording, restarted every 30 minutes so each part stands alone ----
  startRecorder() {
    if (!this.recordingEnabled || !window.MediaRecorder) return;
    const type = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'].find((t) => MediaRecorder.isTypeSupported(t));
    const part = this.part++;
    let seq = 0;
    const recorder = new MediaRecorder(this.sound, { mimeType: type, audioBitsPerSecond: 32000 });
    recorder.ondataavailable = ({ data }) => { if (data.size) this.emit('recording', { part, seq: seq++, blob: data }); };
    recorder.start(TIMING.recorderSlice);
    this.recorder = recorder;
    this.recorderSeconds = 0;
  }

  stopRecorder() {
    const r = this.recorder;
    if (!r || r.state === 'inactive') return Promise.resolve();
    return new Promise((resolve) => { r.addEventListener('stop', resolve, { once: true }); r.stop(); });
  }

  // ---- sessions with Google, or with Soniox when chosen ----
  get service() { return this.soniox ? 'Soniox' : 'Google'; }

  open() {
    const on = this.handlers();
    return this.soniox ? new SonioxConnection(this.soniox, on) : new Connection(this.key, on);
  }

  handlers() {
    return {
      ready: (c) => {
        this.diag.sessions++; // also the one opened early, before it takes over
        if (this.stopped && c !== this.current) return c.finish();
        if (c !== this.current) return;
        this.retries = 0;
        this.emit('state', { state: 'listening' });
        if (this.stopped || this.paused) this.catchUp(c, Infinity);
        if (this.stopped) c.finish();
      },
      interim: (c, text) => {
        if (text) this.wordless = this.renewed = this.quiet = 0;
        if (text && this.segmentStart == null) this.segmentStart = this.elapsed;
        if (c === this.current && !this.draining) this.emit('interim', { text });
      },
      final: (c, text, ago) => {
        this.wordless = this.renewed = this.quiet = 0;
        this.diag.words += text.split(/\s+/).filter(Boolean).length;
        const at = ago == null ? null : Math.max(0, this.elapsed - this.queue.length / 10 - ago);
        if (this.draining && c !== this.draining) this.held.push([text, at]); else this.addSegment(text, at);
      },
      message: (c, msg) => {
        this.diag.messages++;
        if (msg.error) this.diag.last = `Google error ${msg.error.code || ''} ${msg.error.message || ''}`.trim();
        if (msg.error_code) this.diag.last = `Soniox error ${msg.error_code} ${msg.error_type || ''}`.trim();
      },
      close: (c, e) => {
        this.diag.closes.push(`${e.code}${e.reason ? ` ${String(e.reason).slice(0, 120)}` : ''}`);
        if (this.diag.closes.length > 5) this.diag.closes.shift();
        if (e.code !== 1000 || e.reason) this.diag.last = `Connection closed: ${e.code}${e.reason ? ` ${String(e.reason).slice(0, 160)}` : ''}`;
        this.onClose(c, e);
      },
    };
  }

  // Sends the sound that waited while there was no connection. Sent all in one moment, Google skipped
  // whole sentences of it, so it goes at about four times the speed of speech.
  catchUp(c, most = 4) {
    const sound = this.queue.splice(0, most);
    c.burst += sound.length;
    sound.forEach((pcm) => c.audio(pcm));
  }

  connect() {
    this.emit('state', { state: 'connecting' });
    this.current = this.open();
  }

  // After a break the last sound is sent again, so a sentence can arrive twice: unconfirmed before the break,
  // and once more after it. The unconfirmed ones wait in pending.parts, each until it has come back. The new
  // copy is written when it is whole; when only a part of it comes, the old one is. Nothing is dropped unless
  // its words are in what is written. Returns what to write now, or null to wait.
  settle(text, at) {
    const p = this.pending;
    if (!p) return { texts: [text], at };
    const all = p.parts.join(' ');
    // Other scripts cannot be compared, so there enough words of the same sound are the proof.
    if (/[^\u0900-\u0d7f\p{Script=Latin}\P{L}]/u.test(all + text)) {
      const enough = within(all, text) || (p.full && wordList(text).length >= wordList(all).length * 0.6);
      const old = enough ? [] : this.unsettled();
      this.pending = null;
      return { texts: [...old, text], at: p.at };
    }
    const write = [];
    for (const now of sentences(text)) {
      if (!p.parts.length) { write.push(now); continue; }
      if (p.got && saidAgain(now, p.parts[0])) { // the next piece of the one that is coming back
        p.got = joined(p.got, now);
        if (isWhole(p.parts[0], p.got) && share(p.parts[0], p.got) === 1) { write.push(fromStart(p.parts[0], p.got) ? p.got : p.parts[0]); p.parts.shift(); p.got = ''; }
        continue;
      }
      const scores = p.parts.map((old) => alike(old, now)), best = Math.max(...scores);
      if (!best) {
        if (wordList(now).length <= 3 && share(now, `${this.recentText} ${all}`) === 1) continue; // a crumb
        write.push(...this.unsettled(), now);
        p.parts = [];
        continue;
      }
      const k = scores.indexOf(best), old = p.parts[k];
      if (k) { write.push(...this.unsettled(k)); p.parts.splice(0, k); p.got = ''; }
      if (p.got) write.push(...this.unsettled(1).slice(1)); // a different first piece of it, never the same words
      p.got = '';
      if (!isWhole(old, now)) { p.got = now; continue; }
      // A copy that starts in the middle can begin with a wrong number, so its first words come from the old one.
      const more = fromStart(old, now) ? now : removeRepeat(old, now);
      write.push(more === now && !fromStart(old, now) ? (saidAgain(wordList(now).slice(1).join(' '), old) ? old : `${old} ${now}`) : more === now ? now : `${old} ${more}`.trim());
      p.parts.shift();
    }
    if (!p.parts.length) this.pending = null;
    if (!write.length) return null;
    const ready = { texts: write, at: p.at };
    p.at = at ?? this.elapsed;
    return ready;
  }

  // The waiting sentences as they stand. What came back of the first one is added if it says anything else.
  unsettled(count = Infinity) {
    const { parts, got } = this.pending;
    const extra = got && !saidAgain(wordList(got).slice(1).join(' '), parts[0]) ? [got] : [];
    return [parts[0], ...extra, ...parts.slice(1)].slice(0, count + extra.length);
  }

  keepPending() {
    const p = this.pending;
    if (!p) return;
    const texts = this.unsettled();
    this.pending = null;
    for (const text of texts) {
      this.recentText = `${this.recentText} ${text}`.slice(-300);
      this.emit('segment', { t: p.at ?? this.elapsed, text });
    }
  }

  // Google broke off: these words were heard but not confirmed.
  waitFor(text, at, full) {
    const p = this.pending || { parts: [], at, got: '', full: true };
    const before = p.parts.length; // sentences heard one after the other are never the same one
    for (const now of sentences(text)) {
      const scores = p.parts.slice(0, before).map((old) => alike(old, now)), best = Math.max(0, ...scores);
      if (!best) {
        if (p.parts.length && wordList(now).length <= 3 && share(now, `${this.recentText} ${p.parts.join(' ')}`) === 1) continue;
        p.parts.push(now);
        continue;
      }
      const k = scores.indexOf(best), old = p.parts[k]; // the fuller of the two waits on
      if (isWhole(old, now) && fromStart(old, now) && (!finished(old) || (finished(now) && share(old, now) >= 0.9))) p.parts[k] = now;
      else if (!saidAgain(now, old)) p.parts.push(now);
    }
    p.full = p.full && full;
    this.pending = p.parts.length ? p : null;
  }

  addSegment(text, at = null) {
    // After a break, a few words that end the last sentence can come back on their own.
    if (this.replayed != null && this.elapsed - this.replayed < 20 && wordList(text).length <= 6
      && ` ${wordList(this.recentText).join(' ')} `.includes(` ${wordList(text).join(' ')} `)) return;
    // A longer sentence that was already written can come back whole.
    if (this.replayed != null && this.elapsed - this.replayed < 30 && wordList(text).length > 6 && saidAgain(text, this.recentText)) return;
    // What comes back first can be the end of the sentence before the unfinished one, usually misheard,
    // because the sound sent again starts two seconds early. The unfinished one goes on waiting.
    const first = this.firstBack;
    this.firstBack = false;
    if (first && this.pending && wordList(text).length <= 3 && !/\p{N}/u.test(text) && !within(text, this.pending.parts.join(' '))) return;
    // The same with a few more words: "and 50 rupees for each visit" after "350 rupees for each visit".
    if (first && this.pending && wordList(text).length <= 6 && !saidAgain(text, this.pending.parts.join(' '))
      && wordList(text).slice(-3).join(' ') === wordList(this.recentText).slice(-3).join(' ')) return;
    const ready = this.settle(text, at);
    if (!ready) return;
    const t = ready.at ?? this.segmentStart ?? this.elapsed;
    this.segmentStart = null;
    this.emit('interim', { text: '' });
    for (let one of ready.texts) {
      if (this.trimNext) { one = removeRepeat(this.recentText, one).replace(/^[\s.,;:!?।]+/, ''); this.trimNext = false; }
      if (!one) continue;
      this.recentText = `${this.recentText} ${one}`.slice(-300);
      this.emit('segment', { t, text: one });
    }
  }

  onClose(c, event) {
    if (c === this.current && !c.closing && !this.stopped && c.tail?.length) {
      // Google broke off, perhaps in the middle of a sentence: what it had not confirmed goes again.
      let text = withoutLeftover(c.words(), this.recentText);
      if (this.pending?.got) text = withoutLeftover(text, this.pending.parts[0]);
      const at = Math.max(0, this.elapsed - (c.seconds - (c.unsure[0]?.from ?? c.from)));
      c.interim = '';
      c.unsure = [];
      if (text) this.waitFor(text, at, c.tail.length < 400);
      this.queue.unshift(...c.tail.splice(0));
      this.trimNext = true;
      this.replayed = this.elapsed;
      this.firstBack = true;
    }
    if (c.interim || c.unsure?.length) { // words heard but never confirmed
      const text = c.words ? c.words() : c.interim;
      c.interim = '';
      if (c.unsure) c.unsure = [];
      c.on.final(c, text);
    }
    if (c === this.draining) {
      this.draining = null;
      if (this.overlapped) this.trimNext = true;
      this.held.splice(0).forEach(([text, at]) => this.addSegment(text, at));
      if (this.stopped && !this.current) this.ended();
      return;
    }
    if (c === this.next) { this.next = null; this.overlapLeft = 0; this.retryNextAt = this.elapsed + 10; return; }
    if (c !== this.current) return;
    this.current = null;
    if (this.stopped) { if (!this.draining) this.ended(); return; }

    const error = event.error || new GeminiError(event.reason ? classify(0, event.reason) : 'offline', event.reason);
    const { kind } = error;
    // Losing the talk is worse than changing the service, so Google takes over. The sound
    // that arrived meanwhile is waiting in the queue and goes to Google first.
    if (this.soniox && this.key && (['key', 'money'].includes(kind) || (this.retries >= 3 && navigator.onLine))) {
      this.soniox = '';
      this.retries = 0;
      this.diag.switched = true;
      this.emit('notice', { message: `${error.message} Google is listening instead.` });
      this.connect();
      return;
    }
    if (['key', 'money', 'daily'].includes(kind) || (kind !== 'offline' && this.retries >= 5)) {
      this.gaveUp = true;
      this.lostAudio = true;
      this.queue = [];
      this.keepPending();
      this.emit('state', { state: 'recording-only', message: error.message });
      return;
    }
    const wait = Math.min(15, 2 ** this.retries++);
    this.emit('state', { state: 'reconnecting' });
    this.reconnectTimer = setTimeout(() => this.connect(), wait * 1000);
  }

  // When another program keeps the computer fully busy, sound is lost before the app can hear it. Said at
  // once, the user can still do something about it. Looked at every 10 seconds, said every 3 minutes at most.
  watchLoss() {
    if (this.elapsed < (this.lossAt || 10)) return;
    this.lossAt = this.elapsed + 10;
    const lost = this.missing - (this.lossSeen || 0);
    this.lossSeen = this.missing;
    if (lost < 1.5 || performance.now() - (this.lossSaid ?? -Infinity) < 180000) return;
    this.lossSaid = performance.now();
    this.emit('notice', { message: 'This device is very busy, so some words are being missed. Close other heavy programs, such as video editing, games or many tabs.' });
  }

  onAudio({ pcm, level, raw = level }) {
    if (this.stopped || this.paused) return;
    this.since ||= performance.now();
    this.elapsed += 0.1;
    if (this.recorder) this.recorderSeconds += 0.1;
    this.emit('level', { level });
    this.watchLoss();
    // Judged on the sound as it arrived, before it was raised.
    this.quiet = raw < QUIET ? this.quiet + 1 : 0;
    if (raw >= QUIET) this.wordless += 0.1;
    // Twice at most, so that music or a noisy break does not open session after session.
    if (this.wordless >= STUCK * (this.renewed + 1) && this.renewed < 2 && this.current?.ready) {
      this.renewed++;
      this.current.leaving = true;
    }
    const hint = this.quiet >= 100 ? 'no-speech' : this.wordless >= 20 ? 'no-words' : '';
    if (hint !== this.hint && this.current?.ready) {
      this.hint = hint;
      this.emit('state', { state: hint || 'listening', message: {
        'no-speech': 'Almost no sound is coming in. Check which microphone is used: earbuds hear only the wearer. For a video on this computer, use Computer sound.',
        'no-words': 'Sound is coming in, but no words are recognised yet. Move closer to the speaker, or use the laptop or phone microphone instead of earbuds.',
      }[hint] });
    }

    if (this.recorder && this.recorderSeconds >= TIMING.recorderPart) {
      this.recorderSeconds = 0;
      this.recorder.stop();
      this.startRecorder();
    }
    // Everything is sent. A loudness check here once held back a third of a real recording,
    // and most of it in a noisy room; Google's model is the better judge of what is speech.
    if (this.gaveUp) return;

    const c = this.current;
    if (!c?.ready) {
      this.queue.push(pcm);
      if (this.queue.length > TIMING.maxQueue) { this.queue.shift(); this.lostAudio = true; }
      return;
    }
    if (this.queue.length) {
      this.queue.push(pcm);
      this.catchUp(c);
      if (this.queue.length) return;
    } else c.audio(pcm);

    const limits = c.limits || TIMING;
    if (c.age >= limits.prepare && !this.next && !this.draining && this.elapsed >= (this.retryNextAt || 0)) this.next = this.open();
    if (!this.next?.ready) return;
    if (this.overlapLeft > 0) {
      this.next.audio(pcm);
      this.overlapLeft -= 0.1;
      if (this.overlapLeft <= 0) this.switchOver(true);
    } else if (this.quiet >= 5) this.switchOver(false);
    else if (c.age >= limits.force) this.overlapLeft = TIMING.overlap;
  }

  switchOver(overlapped) {
    this.overlapped = overlapped;
    this.overlapLeft = 0;
    this.draining = this.current;
    this.current = this.next;
    this.next = null;
    this.draining.finish();
  }

  setPaused(paused) {
    if (paused && !this.paused && this.since) { this.clock += (performance.now() - this.since) / 1000; this.since = 0; }
    this.paused = paused;
    if (paused && this.current?.ready) this.catchUp(this.current, Infinity);
    if (this.soniox && !this.gaveUp && !this.stopped) this.restSoniox(paused);
    if (this.recorder?.state === (paused ? 'recording' : 'paused')) this.recorder[paused ? 'pause' : 'resume']();
    this.emit('state', { state: paused ? 'paused' : this.gaveUp ? 'recording-only' : this.current?.ready ? 'listening' : 'reconnecting' });
  }

  // Soniox charges for the time a session is open, so none stays open during a pause.
  restSoniox(paused) {
    if (!paused) { if (!this.current) this.connect(); return; }
    clearTimeout(this.reconnectTimer);
    this.next?.finish();
    if (!this.current || this.draining) return; // a change of session is under way: keep it alive
    this.overlapped = false;
    this.draining = this.current;
    this.current = null;
    this.draining.finish();
  }

  async stop() {
    if (this.stopped) return;
    if (this.missing > Math.max(5, this.elapsed * 0.03)) this.lostAudio = true; // use the full recording
    this.stopped = true;
    this.emit('state', { state: 'finishing' });
    await this.stopRecorder();
    this.stream.getTracks().forEach((t) => t.stop());
    this.extra?.getTracks().forEach((t) => t.stop());
    document.removeEventListener('visibilitychange', this.resumeContext);
    window.removeEventListener('focus', this.resumeContext);
    this.context.close();
    clearTimeout(this.reconnectTimer);
    this.next?.finish();
    if (this.current) {
      if (this.current.ready) { this.catchUp(this.current, Infinity); this.current.finish(); }
      else setTimeout(() => this.current?.finish(), 5000);
    } else if (!this.draining) {
      // Stopped while the connection was broken: open it once more for the sound still waiting.
      if (this.queue.length && !this.gaveUp) this.current = this.open(); else this.ended();
    }
    setTimeout(() => this.ended(), 30000); // never leave the listener waiting on a dead connection
  }

  ended() {
    if (this.done) return;
    this.done = true;
    this.keepPending();
    // Sound still waiting here was never sent: a session that came back in time sends it first.
    if (this.queue.length) this.lostAudio = true;
    this.emit('ended', { lostAudio: this.lostAudio });
  }
}
