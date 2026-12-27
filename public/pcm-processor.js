class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    // 480 samples at 16 kHz = 30 ms per chunk
    this.chunkSize = 480;
    this.out = new Int16Array(this.chunkSize);
    this.outLen = 0;
    this.phase = 0;
    this.prevSample = 0;
    this.sumSq = 0;
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input || input.length === 0) return true;

    const ratio = sampleRate / this.targetRate;
    let pos = this.phase;

    while (pos < input.length) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = idx === 0 ? this.prevSample : input[idx - 1];
      const s1 = input[idx];
      const sample = s0 + (s1 - s0) * frac;
      const clamped = Math.max(-1, Math.min(1, sample));

      this.sumSq += clamped * clamped;
      this.out[this.outLen++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;

      if (this.outLen >= this.chunkSize) {
        const rms = Math.sqrt(this.sumSq / this.chunkSize);
        const buf = this.out.buffer;
        this.port.postMessage({ pcm: buf, rms }, [buf]);
        this.out = new Int16Array(this.chunkSize);
        this.outLen = 0;
        this.sumSq = 0;
      }
      pos += ratio;
    }

    this.phase = pos - input.length;
    this.prevSample = input[input.length - 1];
    return true;
  }
}

registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
