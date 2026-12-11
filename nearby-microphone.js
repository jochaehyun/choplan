// The modem uses 48 kHz. Keep fractional phase between render blocks for devices
// whose audio graph runs at a different rate. The node's output remains silent.
class QuokkaMicCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Float32Array(1024);
    this.used = 0;
    this.position = 0;
    this.previous = 0;
    this.step = sampleRate / 48000;
  }
  process(inputs) {
    const mono = inputs[0]?.[0];
    if (!mono?.length) return true;
    let x = this.position;
    while (x < mono.length - 1) {
      const i = Math.floor(x);
      const left = i < 0 ? this.previous : mono[i];
      this.samples[this.used++] = left + (mono[i + 1] - left) * (x - i);
      if (this.used === this.samples.length) {
        this.port.postMessage(this.samples, [this.samples.buffer]);
        this.samples = new Float32Array(1024);
        this.used = 0;
      }
      x += this.step;
    }
    this.previous = mono[mono.length - 1];
    this.position = x - mono.length;
    return true;
  }
}
registerProcessor('quokka-mic-capture', QuokkaMicCapture);
