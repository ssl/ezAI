// Runs on the audio thread: turns the microphone into 16 kHz mono Int16 PCM, a tenth of a second at a time, with how loud
// each piece was (core/live-voice.js listens).

const RATE = 16000;
const FRAME = RATE / 10;

class PcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    /** Input samples per output sample; the context usually runs at 16 kHz already, then it is 1. */
    this.step = sampleRate / RATE;
    this.phase = 0;
    this.acc = 0;
    this.count = 0;
    this.frame = new Int16Array(FRAME);
    this.filled = 0;
    this.energy = 0;
  }

  /** @param {Float32Array[][]} inputs */
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    for (const sample of channel) {
      // the mean of the input samples that fall in one output sample: enough of a low-pass for speech
      this.acc += sample;
      this.count++;
      this.phase++;
      if (this.phase < this.step) continue;
      this.phase -= this.step;
      const v = Math.max(-1, Math.min(1, this.acc / this.count));
      this.acc = 0;
      this.count = 0;
      this.frame[this.filled++] = v < 0 ? v * 0x8000 : v * 0x7fff;
      this.energy += v * v;
      if (this.filled < FRAME) continue;
      const pcm = this.frame.buffer;
      this.port.postMessage({ pcm, rms: Math.sqrt(this.energy / FRAME) }, [pcm]);
      this.frame = new Int16Array(FRAME);
      this.filled = 0;
      this.energy = 0;
    }
    return true;
  }
}

registerProcessor('ez-pcm', PcmProcessor);
