// Converts sound of any sample rate to 16 kHz mono 16-bit, in 100 ms pieces.
//
// With focus on (processorOptions.focus), it also turns down sound that is not the main
// speaker. The speaker is taken to be the loudest voice: their level is the loud end
// (90th percentile) of the last 15 seconds of speech, and every piece more than 8 dB
// below it is lowered by 18 dB (other voices further away, a TV, noise between sentences).
// One piece of look-ahead and a 0.6-second hold keep first and last syllables and the
// softer sounds inside the speaker's own sentences. Nothing is removed completely.
const RATE = 16000;
const SIZE = RATE / 10;
const HOLD = 6; // pieces (0.6 s) the gate stays open after speech
const LOW = 0.12; // gain for sound that is not the speaker (about -18 dB)
const MARGIN = 0.4; // the speaker's loud level minus 8 dB
const RECENT = 150; // pieces of speech remembered (15 seconds)

class Pcm16k extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.focus = !!options?.processorOptions?.focus;
    this.step = sampleRate / RATE;
    this.sum = 0;
    this.count = 0;
    this.position = 0;
    this.out = new Float32Array(SIZE);
    this.filled = 0;
    this.floor = 0; // background level
    this.recent = []; // levels of recent pieces that were louder than the background
    this.pending = null; // the piece held back for look-ahead
    this.hold = 0;
    this.gain = 1;
  }

  static rms(samples) {
    let e = 0;
    for (const s of samples) e += s * s;
    return Math.sqrt(e / samples.length);
  }

  // Learns levels from each new piece and says whether it sounds like the speaker.
  isSpeech(level) {
    if (!this.floor) this.floor = level || 1e-4;
    this.floor = level < this.floor ? 0.7 * this.floor + 0.3 * level : this.floor * 1.003;
    const above = Math.max(this.floor * 2.5, 0.004);
    if (level <= above) return false;
    this.recent.push(level);
    if (this.recent.length > RECENT) this.recent.shift();
    // Until 2 seconds of sound have been heard, nothing more is turned down.
    if (this.recent.length < 20) return true;
    const sorted = [...this.recent].sort((a, b) => a - b);
    return level > sorted[Math.floor(sorted.length * 0.9)] * MARGIN;
  }

  send(samples, gainFrom, gainTo) {
    const pcm = new Int16Array(SIZE);
    let e = 0;
    for (let i = 0; i < SIZE; i++) {
      const s = Math.max(-1, Math.min(1, samples[i] * (gainFrom + ((gainTo - gainFrom) * i) / SIZE)));
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      e += s * s;
    }
    this.port.postMessage({ pcm: pcm.buffer, level: Math.sqrt(e / SIZE) }, [pcm.buffer]);
  }

  piece(samples) {
    if (!this.focus) return this.send(samples, 1, 1);
    const speech = this.isSpeech(Pcm16k.rms(samples));
    if (this.pending) {
      // The held piece is kept at full level if it, or the piece after it, is speech.
      if (speech || this.pending.speech) this.hold = HOLD;
      const target = this.hold > 0 ? 1 : LOW;
      if (this.hold > 0) this.hold--;
      this.send(this.pending.samples, this.gain, target); // fades within the piece, no clicks
      this.gain = target;
    }
    this.pending = { samples, speech };
  }

  process([channels]) {
    const length = channels[0]?.length || 0;
    for (let i = 0; i < length; i++) {
      let v = 0;
      for (const c of channels) v += c[i];
      this.sum += v / channels.length;
      this.count++;
      this.position++;
      // Averaging the samples that fall into one output step also softens aliasing.
      while (this.position >= this.step) {
        this.position -= this.step;
        this.out[this.filled++] = this.sum / this.count;
        if (this.position < this.step) { this.sum = 0; this.count = 0; }
        if (this.filled === SIZE) {
          this.piece(this.out);
          this.out = new Float32Array(SIZE);
          this.filled = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('pcm-16k', Pcm16k);
