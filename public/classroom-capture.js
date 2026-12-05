// The classroom AudioContext requests 16 kHz mono, matching the speech worker.
class LectureCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.blocks = [];
    this.preroll = [];
    this.samples = 0;
    this.silence = 0;
    const malay = options.processorOptions?.language === 'ms';
    this.firstPreview = sampleRate * (malay ? 1.8 : 1);
    this.pauseSamples = sampleRate * (malay ? 0.8 : 0.55);
    this.previewAt = this.firstPreview;
    this.segment = 0;
    this.closed = false;
    this.port.onmessage = () => {
      this.closed = true;
      this.publish(true);
      this.port.postMessage({ stopped: true });
    };
  }
  publish(final) {
    if (this.samples >= sampleRate / 5) {
      const pcm = new Float32Array(this.samples);
      let offset = 0;
      for (const block of this.blocks) { pcm.set(block, offset); offset += block.length; }
      this.port.postMessage({ pcm, rate: sampleRate, segment: this.segment, final }, [pcm.buffer]);
    }
    if (final) {
      this.blocks = [];
      this.samples = this.silence = 0;
      this.previewAt = this.firstPreview;
      this.segment++;
    }
  }
  process(inputs) {
    if (this.closed) return false;
    const audio = inputs[0]?.[0];
    if (!audio?.length) return true;
    let energy = 0;
    for (const value of audio) energy += value * value;
    const voiced = energy / audio.length > 0.000006;
    const block = audio.slice();
    if (!this.samples && !voiced) {
      this.preroll.push(block);
      if (this.preroll.length * block.length > sampleRate * 0.18) this.preroll.shift();
      return true;
    }
    if (!this.samples) {
      this.blocks = this.preroll;
      this.preroll = [];
      for (const prior of this.blocks) this.samples += prior.length;
    }
    this.blocks.push(block);
    this.samples += block.length;
    this.silence = voiced ? 0 : this.silence + block.length;
    if (this.silence >= this.pauseSamples || this.samples >= sampleRate * 9) this.publish(true);
    else if (this.samples >= this.previewAt) {
      this.publish(false);
      this.previewAt += sampleRate * 1.15;
    }
    return true;
  }
}
registerProcessor('lecture-capture', LectureCapture);
