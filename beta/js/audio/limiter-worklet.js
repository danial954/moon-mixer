// Look-ahead peak limiter (AudioWorklet). Stereo-linked, no makeup gain.
//  * look-ahead window L: gain starts dropping before a peak arrives
//  * sliding-window minimum of required gain (monotonic deque, O(1))
//  * smooth attack inside the window, exponential release
//  * final safety clamp guarantees |out| <= ceiling
// Output is delayed by L samples; the exporter compensates for it.
class PeakLimiter extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'ceiling', defaultValue: -1, minValue: -24, maxValue: 0, automationRate: 'k-rate' },
      { name: 'release', defaultValue: 0.1, minValue: 0.01, maxValue: 2, automationRate: 'k-rate' },
    ];
  }

  constructor(opts) {
    super();
    const o = (opts && opts.processorOptions) || {};
    this.L = Math.max(1, o.lookahead | 0 || Math.round(sampleRate * 0.005));
    this.report = !!o.report;
    this.size = this.L + 1;
    this.delay = [new Float32Array(this.size), new Float32Array(this.size)];
    this.req = new Float32Array(this.size); // required gain ring (same index as delay)
    this.dq = new Int32Array(this.size * 2); this.dqv = new Float32Array(this.size * 2);
    this.head = 0; this.tail = 0; // deque over absolute sample counter
    this.n = 0;
    this.g = 1;
    this.minG = 1; this.lastReport = 0;
  }

  process(inputs, outputs, params) {
    const input = inputs[0], output = outputs[0];
    const ceil = Math.pow(10, params.ceiling[0] / 20);
    const relCoef = Math.exp(-1 / (params.release[0] * sampleRate));
    const atkCoef = Math.exp(-1 / (this.L / 4));
    const C = output.length;
    const frames = output[0].length;
    const L = this.L, size = this.size, dq = this.dq, dqv = this.dqv, cap = dq.length;
    for (let i = 0; i < frames; i++) {
      // 1) incoming frame -> required gain
      let peak = 0;
      for (let c = 0; c < C; c++) {
        const ch = input[c] || input[0];
        const x = ch ? ch[i] : 0;
        const a = x < 0 ? -x : x;
        if (a > peak) peak = a;
      }
      const need = peak > ceil ? ceil / peak : 1;
      const w = this.n % size;
      for (let c = 0; c < C; c++) {
        const ch = input[c] || input[0];
        this.delay[c][w] = ch ? ch[i] : 0;
      }
      // 2) sliding min over the last L+1 required gains
      while (this.tail > this.head && dqv[(this.tail - 1) % cap] >= need) this.tail--;
      dq[this.tail % cap] = this.n; dqv[this.tail % cap] = need; this.tail++;
      while (dq[this.head % cap] <= this.n - size) this.head++;
      const target = dqv[this.head % cap];
      // 3) smooth gain
      if (target < this.g) this.g = target + (this.g - target) * atkCoef;
      else this.g = target + (this.g - target) * relCoef;
      // 4) delayed output + safety clamp
      const r = (this.n + 1) % size; // oldest sample = n - L
      for (let c = 0; c < C; c++) {
        let y = this.delay[c][r] * this.g;
        if (y > ceil) y = ceil; else if (y < -ceil) y = -ceil;
        output[c][i] = this.n >= L ? y : 0;
      }
      if (this.g < this.minG) this.minG = this.g;
      this.n++;
    }
    if (this.report && currentTime - this.lastReport > 0.05) {
      this.port.postMessage(20 * Math.log10(this.minG));
      this.minG = 1; this.lastReport = currentTime;
    }
    return true;
  }
}
registerProcessor('peak-limiter', PeakLimiter);

// Noise gate (AudioWorklet): opens above threshold, holds, then closes to
// `range` dB. Envelope follower on the stereo-linked peak. This is a gate,
// not spectral noise reduction (that is done offline in dsp-worker.js).
class NoiseGate extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'threshold', defaultValue: -45, minValue: -90, maxValue: 0, automationRate: 'k-rate' },
      { name: 'attack', defaultValue: 0.005, minValue: 0.0005, maxValue: 0.5, automationRate: 'k-rate' },
      { name: 'hold', defaultValue: 0.08, minValue: 0, maxValue: 2, automationRate: 'k-rate' },
      { name: 'release', defaultValue: 0.15, minValue: 0.01, maxValue: 3, automationRate: 'k-rate' },
      { name: 'range', defaultValue: -40, minValue: -90, maxValue: 0, automationRate: 'k-rate' },
    ];
  }
  constructor() { super(); this.env = 0; this.g = 0; this.holdLeft = 0; }
  process(inputs, outputs, P) {
    const input = inputs[0], output = outputs[0];
    const thr = Math.pow(10, P.threshold[0] / 20), floor = Math.pow(10, P.range[0] / 20);
    const aC = Math.exp(-1 / (P.attack[0] * sampleRate)), rC = Math.exp(-1 / (P.release[0] * sampleRate));
    const detR = Math.exp(-1 / (0.03 * sampleRate));
    const holdN = P.hold[0] * sampleRate;
    const frames = output[0].length;
    for (let i = 0; i < frames; i++) {
      let peak = 0;
      for (let c = 0; c < output.length; c++) {
        const ch = input[c] || input[0];
        const a = ch ? Math.abs(ch[i]) : 0;
        if (a > peak) peak = a;
      }
      this.env = peak > this.env ? peak : this.env * detR;
      if (this.env >= thr) this.holdLeft = holdN; else if (this.holdLeft > 0) this.holdLeft--;
      const target = this.holdLeft > 0 ? 1 : floor;
      this.g = target > this.g ? target + (this.g - target) * aC : target + (this.g - target) * rC;
      for (let c = 0; c < output.length; c++) {
        const ch = input[c] || input[0];
        output[c][i] = ch ? ch[i] * this.g : 0;
      }
    }
    return true;
  }
}
registerProcessor('noise-gate', NoiseGate);

// Recorder tap: forwards the microphone signal to the main thread in blocks,
// each stamped with the AudioContext frame of its first sample, so a take can
// be placed on the timeline with the same clock that drives playback.
class RecorderTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false; this.buf = null; this.n = 0; this.start = 0; this.size = 8192;
    this.port.onmessage = (e) => {
      if (e.data === 'start') { this.on = true; this.n = 0; this.buf = null; }
      else if (e.data === 'stop') { this.flush(); this.on = false; this.port.postMessage({ done: true }); }
    };
  }
  flush() {
    if (this.buf && this.n) {
      const out = this.buf.slice(0, this.n);
      this.port.postMessage({ frame: this.start, data: out }, [out.buffer]);
    }
    this.buf = null; this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!this.on || !ch) return true;
    let i = 0;
    while (i < ch.length) {
      if (!this.buf) { this.buf = new Float32Array(this.size); this.n = 0; this.start = currentFrame + i; }
      const k = Math.min(ch.length - i, this.size - this.n);
      // mono: average all input channels
      if (inputs[0].length > 1) {
        for (let j = 0; j < k; j++) { let s = 0; for (const c of inputs[0]) s += c[i + j]; this.buf[this.n + j] = s / inputs[0].length; }
      } else this.buf.set(ch.subarray(i, i + k), this.n);
      this.n += k; i += k;
      if (this.n === this.size) this.flush();
    }
    return true;
  }
}
registerProcessor('recorder-tap', RecorderTap);
