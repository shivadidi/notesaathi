import { MODELS, liveUrl, classify, GeminiError } from './gemini.js';

// Google ends a live session after 10 minutes, so the next one is opened early.
// The switch waits for a pause in speech. If there is none, both sessions hear
// the same two seconds and the repeated words are removed.
export const TIMING = {
  prepare: 8.5 * 60, force: 9.25 * 60, overlap: 2, drain: 5,
  recorderPart: 30 * 60, recorderSlice: 5000, maxQueue: 1200,
};
const QUIET = 0.008;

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
  constructor(key, { focus = false } = {}) {
    super();
    this.key = key;
    this.focus = focus;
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
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  static openMicrophone(focus = false) {
    const audio = { echoCancellation: false, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
    // Some browsers can isolate the voice nearest the microphone with a built-in model.
    if (focus && navigator.mediaDevices.getSupportedConstraints?.().voiceIsolation) audio.voiceIsolation = true;
    return navigator.mediaDevices.getUserMedia({ audio });
  }

  static async openComputerSound() {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }, systemAudio: 'include' });
    if (!stream.getAudioTracks().length) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error('No sound was shared. Try again and turn on the “share audio” switch in the browser’s window.');
    }
    return stream;
  }

  async start(stream) {
    this.stream = stream;
    this.sound = new MediaStream(stream.getAudioTracks());
    this.context = new AudioContext();
    await this.context.audioWorklet.addModule(new URL('./audio-worklet.js', import.meta.url));
    await this.context.resume();
    let chain = this.context.createMediaStreamSource(this.sound);
    if (this.focus) {
      // Speech sits between about 100 Hz and 7 kHz. Below is hum, fans, traffic and knocks on
      // the table; above is hiss. Neither carries words.
      const low = new BiquadFilterNode(this.context, { type: 'highpass', frequency: 100, Q: 0.7 });
      const high = new BiquadFilterNode(this.context, { type: 'lowpass', frequency: 7000, Q: 0.7 });
      chain.connect(low).connect(high);
      chain = high;
      // The recording keeps the filtered sound but is never turned down, so no word can be lost from it.
      const toRecorder = this.context.createMediaStreamDestination();
      chain.connect(toRecorder);
      this.sound = toRecorder.stream;
    }
    this.node = new AudioWorkletNode(this.context, 'pcm-16k', { numberOfOutputs: 1, processorOptions: { focus: this.focus } });
    this.node.port.onmessage = ({ data }) => this.onAudio(data);
    chain.connect(this.node).connect(this.context.destination); // the node outputs silence
    this.context.onstatechange = () => {
      if (!this.stopped && this.context.state !== 'running') this.context.resume().catch(() => {});
    };
    stream.getTracks().forEach((t) => t.addEventListener('ended', () => this.stop()));
    this.part = 0;
    this.startRecorder();
    this.connect();
  }

  // ---- local recording, restarted every 30 minutes so each part stands alone ----
  startRecorder() {
    if (!window.MediaRecorder) return;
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

  // ---- Google sessions ----
  open() {
    return new Connection(this.key, {
      ready: (c) => {
        if (this.stopped && c !== this.current) return c.finish();
        if (c !== this.current) return;
        this.retries = 0;
        this.emit('state', { state: 'listening' });
        for (const pcm of this.queue.splice(0)) c.audio(pcm);
        if (this.stopped) c.finish();
      },
      interim: (c, text) => {
        if (text && this.segmentStart == null) this.segmentStart = this.elapsed;
        if (c === this.current && !this.draining) this.emit('interim', { text });
      },
      final: (c, text) => (this.draining && c !== this.draining ? this.held.push(text) : this.addSegment(text)),
      close: (c, e) => this.onClose(c, e),
    });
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

    const kind = event.reason ? classify(0, event.reason) : 'offline';
    if (kind === 'key' || kind === 'daily' || (kind !== 'offline' && this.retries >= 5)) {
      this.gaveUp = true;
      this.lostAudio = true;
      this.queue = [];
      this.emit('state', { state: 'recording-only', message: new GeminiError(kind, event.reason).message });
      return;
    }
    const wait = Math.min(15, 2 ** this.retries++);
    this.emit('state', { state: 'reconnecting' });
    this.reconnectTimer = setTimeout(() => this.connect(), wait * 1000);
  }

  onAudio({ pcm, level }) {
    if (this.stopped || this.paused) return;
    this.elapsed += 0.1;
    this.recorderSeconds += 0.1;
    this.emit('level', { level });
    this.quiet = level < QUIET ? this.quiet + 1 : 0;

    if (this.recorder && this.recorderSeconds >= TIMING.recorderPart) {
      this.recorderSeconds = 0;
      this.recorder.stop();
      this.startRecorder();
    }
    if (this.gaveUp) return;

    const c = this.current;
    if (!c?.ready) {
      this.queue.push(pcm);
      if (this.queue.length > TIMING.maxQueue) { this.queue.shift(); this.lostAudio = true; }
      return;
    }
    c.audio(pcm);

    if (c.age >= TIMING.prepare && !this.next && !this.draining && this.elapsed >= (this.retryNextAt || 0)) this.next = this.open();
    if (!this.next?.ready) return;
    if (this.overlapLeft > 0) {
      this.next.audio(pcm);
      this.overlapLeft -= 0.1;
      if (this.overlapLeft <= 0) this.switchOver(true);
    } else if (this.quiet >= 5) this.switchOver(false);
    else if (c.age >= TIMING.force) this.overlapLeft = TIMING.overlap;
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
    this.paused = paused;
    if (this.recorder?.state === (paused ? 'recording' : 'paused')) this.recorder[paused ? 'pause' : 'resume']();
    this.emit('state', { state: paused ? 'paused' : this.gaveUp ? 'recording-only' : this.current?.ready ? 'listening' : 'reconnecting' });
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.emit('state', { state: 'finishing' });
    await this.stopRecorder();
    this.stream.getTracks().forEach((t) => t.stop());
    this.context.close();
    clearTimeout(this.reconnectTimer);
    this.next?.finish();
    if (this.current) {
      if (this.current.ready) this.current.finish();
      else setTimeout(() => this.current?.finish(), 5000);
    } else if (!this.draining) this.ended();
  }

  ended() {
    if (this.done) return;
    this.done = true;
    // Sound still waiting here was never sent: a session that came back in time sends it first.
    if (this.queue.length) this.lostAudio = true;
    this.emit('ended', { lostAudio: this.lostAudio });
  }
}
