// Run with node --test nearby-microphone.test.cjs. Exercises the actual modem and worklet.
const assert = require('node:assert/strict');
const test = require('node:test');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');
const loadModem = require('./ggwave-0.4.0.js');

test('response tones survive different microphone rates and render-block boundaries', async () => {
  const modem = await loadModem({ print() {}, printErr() {} });
  const defaults = modem.getDefaultParameters();
  const tx = modem.init({ ...defaults, operatingMode: modem.GGWAVE_OPERATING_MODE_TX });
  const packet = Uint8Array.from({ length: 129 }, (_, i) => (i * 137) % 256);
  const pcm = modem.encode(tx, packet, modem.ProtocolId.GGWAVE_PROTOCOL_AUDIBLE_FASTEST, 35);
  const sound = new Float32Array(Uint8Array.from(pcm).buffer);
  modem.free(tx);
  const source = readFileSync(join(__dirname, 'nearby-microphone.js'), 'utf8');

  for (const sampleRate of [44100, 48000, 96000]) {
    const rx = modem.init({ ...defaults, operatingMode: modem.GGWAVE_OPERATING_MODE_RX });
    try {
      let Capture, decoded;
      class AudioWorkletProcessor {
        constructor() {
          this.port = { postMessage(samples) {
            const data = modem.decode(rx, new Uint8Array(samples.buffer));
            if (data.length) decoded = Uint8Array.from(data);
          } };
        }
      }
      runInNewContext(source, { sampleRate, AudioWorkletProcessor, registerProcessor(name, type) { Capture = type; } });
      const mic = new Capture();
      const block = new Float32Array(128);
      const duration = Math.ceil(sound.length * sampleRate / 48000) + sampleRate / 2;
      for (let offset = 0; offset < duration; offset += block.length) {
        for (let n = 0; n < block.length; n++) {
          const position = (offset + n - 4096) * 48000 / sampleRate;
          const i = Math.floor(position), f = position - i;
          const value = (sound[i] || 0) * (1 - f) + (sound[i + 1] || 0) * f;
          block[n] = 0.6 * value + 0.0004 * Math.sin((offset + n) * 0.41);
        }
        mic.process([[block]]);
      }
      assert.deepEqual(decoded, packet, 'input sample rate ' + sampleRate);
    } finally { modem.free(rx); }
  }
});
