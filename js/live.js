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

class Connection {
  constructor(key, on) {
    this.on = on;
    this.ready = false;
    this.closing = false;
    this.seconds = 0;
    this.born = performance.now();
    this.leaving = false;
    this.interim = '';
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
      if (content?.interimInputTranscription) {
        this.interim = content.interimInputTranscription.text || '';
        this.on.interim?.(this, this.interim);
      }
      if (content?.inputTranscription?.text) {
        this.interim = '';
        this.on.final?.(this, content.inputTranscription.text.trim());
      }
    };
    this.ws.onclose = (e) => { this.ready = false; clearTimeout(this.timer); this.on.close?.(this, e); };
    this.timer = setTimeout(() => { if (!this.ready) this.ws.close(); }, 15000);
  }

  // Google's 10-minute limit runs on the clock, also while paused, so count whichever is more.
  get age() { return this.leaving ? Infinity : Math.max(this.seconds, (performance.now() - this.born) / 1000); }

  audio(pcm) {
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
        for (const pcm of this.queue.splice(0)) c.audio(pcm);
        if (this.stopped) c.finish();
      },
      interim: (c, text) => {
        if (text) this.wordless = this.renewed = this.quiet = 0;
        if (text && this.segmentStart == null) this.segmentStart = this.elapsed;
        if (c === this.current && !this.draining) this.emit('interim', { text });
      },
      final: (c, text) => {
        this.wordless = this.renewed = this.quiet = 0;
        this.diag.words += text.split(/\s+/).filter(Boolean).length;
        if (this.draining && c !== this.draining) this.held.push(text); else this.addSegment(text);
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

  connect() {
    this.emit('state', { state: 'connecting' });
    this.current = this.open();
  }

  addSegment(text) {
    if (this.trimNext) { text = removeRepeat(this.recentText, text); this.trimNext = false; }
    const t = this.segmentStart ?? this.elapsed;
    this.segmentStart = null;
    this.emit('interim', { text: '' });
    if (!text) return;
    this.recentText = `${this.recentText} ${text}`.slice(-300);
    this.emit('segment', { t, text });
  }

  onClose(c, event) {
    if (c.interim) { // words heard but never confirmed
      const text = c.interim;
      c.interim = '';
      c.on.final(c, text);
    }
    if (c === this.draining) {
      this.draining = null;
      if (this.overlapped) this.trimNext = true;
      this.held.splice(0).forEach((text) => this.addSegment(text));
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
    if (kind === 'key' || kind === 'money' || kind === 'daily' || (kind !== 'offline' && this.retries >= 5)) {
      this.gaveUp = true;
      this.lostAudio = true;
      this.queue = [];
      this.emit('state', { state: 'recording-only', message: error.message });
      return;
    }
    const wait = Math.min(15, 2 ** this.retries++);
    this.emit('state', { state: 'reconnecting' });
    this.reconnectTimer = setTimeout(() => this.connect(), wait * 1000);
  }

  onAudio({ pcm, level, raw = level }) {
    if (this.stopped || this.paused) return;
    this.since ||= performance.now();
    this.elapsed += 0.1;
    if (this.recorder) this.recorderSeconds += 0.1;
    this.emit('level', { level });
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
    c.audio(pcm);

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
      if (this.current.ready) this.current.finish();
      else setTimeout(() => this.current?.finish(), 5000);
    } else if (!this.draining) this.ended();
    setTimeout(() => this.ended(), 30000); // never leave the listener waiting on a dead connection
  }

  ended() {
    if (this.done) return;
    this.done = true;
    // Sound still waiting here was never sent: a session that came back in time sends it first.
    if (this.queue.length) this.lostAudio = true;
    this.emit('ended', { lostAudio: this.lostAudio });
  }
}
