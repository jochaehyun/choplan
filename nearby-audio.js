// Send only the WebRTC answer over sound. The scanned offer identifies the session,
// supplies the compression dictionary and binds authenticated frames to this QR.
window.QuokkaAudio = (() => {
  const text = new TextEncoder();
  const readText = new TextDecoder('utf-8', { fatal: true });
  const chunkSize = 112, headerSize = 17, maxParts = 16;
  const sampleRate = 48000;
  let loading;
  function modem() {
    if (!loading) loading = ggwave_factory({ print() {}, printErr() {} }).then(m => {
      m.disableLog();
      return m;
    }).catch(error => { loading = null; throw error; });
    return loading;
  }
  function bytes(value) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  function join(parts) {
    const result = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let offset = 0;
    for (const p of parts) { result.set(p, offset); offset += p.length; }
    return result;
  }
  const hex = v => Array.from(v, n => n.toString(16).padStart(2, '0')).join('');
  async function binding(offer) {
    const digest = await crypto.subtle.digest('SHA-256', text.encode('quokka-acoustic-answer-1/' + offer));
    const key = await crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt']);
    return { key, tag: QuokkaTools.sha256(offer).slice(0, 12),
      dictionary: text.encode(QuokkaNearby.decode(offer, 'offer').sdp) };
  }
  async function packets(offer, answer) {
    const { key, tag, dictionary } = await binding(offer);
    const raw = text.encode(QuokkaNearby.decode(answer, 'answer').sdp);
    const compressed = QuokkaTools.deflateSync(raw, { level: 9, dictionary });
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const secret = crypto.getRandomValues(new Uint8Array(16));
    const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, join([secret, compressed]));
    const data = join([iv, new Uint8Array(sealed)]);
    const count = Math.ceil(data.length / chunkSize);
    if (count > maxParts) throw Error('연결 정보가 길어 응답 QR이나 연결 코드를 사용해 주세요.');
    const tagBytes = Uint8Array.from(tag.match(/../g), h => parseInt(h, 16));
    const frames = Array.from({ length: count }, (_, i) => join([
      new Uint8Array([81, 65, 1]), tagBytes, iv.subarray(0, 6), new Uint8Array([i, count]),
      data.subarray(i * chunkSize, (i + 1) * chunkSize)
    ]));
    return { frames, secret: hex(secret) };
  }
  function collector(offer, progress, accept, retry) {
    const tag = QuokkaTools.sha256(offer).slice(0, 12);
    let busy = false, transfer = '', parts = new Map();
    return async frame => {
      if (busy || frame.length <= headerSize || frame.length > headerSize + chunkSize ||
          frame[0] !== 81 || frame[1] !== 65 || frame[2] !== 1 || hex(frame.subarray(3, 9)) !== tag) return;
      const index = frame[15], count = frame[16];
      if (count < 1 || count > maxParts || index >= count || (index < count - 1 && frame.length !== headerSize + chunkSize)) return;
      const id = hex(frame.subarray(9, 15)) + '/' + count;
      if (transfer !== id) { transfer = id; parts = new Map(); }
      parts.set(index, frame.slice(headerSize));
      progress(parts.size, count);
      if (parts.size !== count) return;
      busy = true;
      try {
        const data = join(Array.from({ length: count }, (_, i) => parts.get(i)));
        const { key, dictionary } = await binding(offer);
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.subarray(0, 12) }, key, data.subarray(12));
        const opened = new Uint8Array(plain);
        const raw = QuokkaTools.inflateSync(opened.subarray(16), { dictionary, out: new Uint8Array(32000) });
        const sdp = readText.decode(raw);
        if (raw.length === 32000 || !sdp.startsWith('v=0') || !/^a=candidate:/m.test(sdp)) throw Error();
        accept(QuokkaNearby.encode({ type: 'answer', sdp }), hex(opened.subarray(0, 16)));
      } catch {
        busy = false; parts.clear(); retry();
      }
    };
  }

  function channel({ status, getOffer, accept, onSecret }) {
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!Context || !window.crypto?.subtle) throw Error('이 브라우저에서는 응답 QR이나 연결 코드를 사용해 주세요.');
    // Construct and resume from a user gesture, before awaiting the camera or network.
    const context = new Context();
    let waking;
    const resume = () => { if (context.state !== 'running') waking = context.resume().catch(() => {}); };
    async function isRunning() {
      if (context.state !== 'running' && waking) {
        let timer;
        try { await Promise.race([waking, new Promise(done => { timer = setTimeout(done, 1200); })]); }
        finally { clearTimeout(timer); }
      }
      return context.state === 'running';
    }
    resume();
    let closed = false, stream, source, capture, playing, module, instance = -1;
    let listenPending = false, transmitting = false, prepared, savedAnswer;
    function stopCapture() {
      stream?.getTracks().forEach(track => { track.onended = null; track.stop(); });
      if (capture) { capture.port.onmessage = null; capture.port.close(); capture.disconnect(); }
      source?.disconnect();
      capture = source = stream = null;
    }
    function stopPlayback() {
      if (!playing) return;
      playing.onended = null;
      try { playing.stop(); } catch { /* A failed start has nothing to stop. */ }
      playing.disconnect(); playing = null;
    }
    context.onstatechange = () => {
      if (!closed && playing && context.state !== 'running') {
        stopPlayback(); transmitting = false;
        status('sendError', '신호음이 중단됐어요. 아이폰에서 다시 보내 주세요.');
      }
    };
    function close() {
      if (closed) return;
      closed = true;
      stopCapture();
      context.onstatechange = null; stopPlayback();
      if (instance >= 0) module.free(instance);
      context.close().catch(() => {});
    }
    async function setup(receive) {
      module = await modem();
      if (closed) return;
      if (instance >= 0) return;
      const params = module.getDefaultParameters();
      params.operatingMode = receive ? module.GGWAVE_OPERATING_MODE_RX : module.GGWAVE_OPERATING_MODE_TX;
      params.sampleRateInp = sampleRate;
      instance = module.init(params);
      if (instance < 0) throw Error('신호음 준비에 실패했어요.');
    }
    async function listen() {
      if (closed || listenPending || capture) return;
      listenPending = true;
      resume();
      status('pending', '마이크 접근을 허용해 주세요.');
      try {
        if (!context.audioWorklet || !navigator.mediaDevices?.getUserMedia) throw Error();
        const input = await navigator.mediaDevices.getUserMedia({ video: false, audio: {
          channelCount: { ideal: 1 }, echoCancellation: false, noiseSuppression: false, autoGainControl: false
        } });
        if (closed) { input.getTracks().forEach(track => track.stop()); return; }
        stream = input;
        input.getAudioTracks()[0].onended = () => {
          if (!closed && stream === input) {
            stopCapture();
            status('micError', '마이크 연결이 끊겼어요. 입력 장치를 확인한 뒤 다시 켜 주세요.');
          }
        };
        await Promise.all([setup(true), context.audioWorklet.addModule('./nearby-microphone.js')]);
        if (closed) return;
        if (!await isRunning() || stream !== input) throw Error();
        if (closed) return;
        source = context.createMediaStreamSource(input);
        capture = new AudioWorkletNode(context, 'quokka-mic-capture', { channelCount: 1, channelCountMode: 'explicit' });
        let collect;
        capture.port.onmessage = ({ data }) => {
          if (closed) return;
          try {
            const decoded = module.decode(instance, bytes(data));
            if (!decoded.length || !getOffer()) return;
            collect ||= collector(getOffer(), (n, count) => status('listening', '응답 신호음 수신 중 · ' + n + '/' + count),
              (value, secret) => { if (!closed) accept(value, secret); },
              () => { if (!closed) status('listening', '응답을 다시 보내 주세요. 마이크로 듣고 있어요.'); });
            collect(bytes(decoded).slice());
          } catch { stopCapture(); status('micError', '신호음을 읽지 못했어요. 마이크를 다시 켜 주세요.'); }
        };
        source.connect(capture);
        capture.connect(context.destination);
        status('listening', '마이크로 응답 신호음을 기다리고 있어요.');
      } catch (error) {
        stopCapture();
        if (!closed) status('micError', error.name === 'NotAllowedError' ? '마이크 접근을 허용한 뒤 다시 켜 주세요.'
          : '마이크를 시작하지 못했어요. 입력 장치와 사이트 권한을 확인해 주세요.');
      } finally { listenPending = false; }
    }
    async function send(offer, answer) {
      if (closed || transmitting) return;
      transmitting = true;
      try {
        await setup(false);
        if (closed) return;
        if (!await isRunning()) throw Error('버튼을 눌러 응답 신호음을 보내 주세요.');
        if (closed) return;
        if (savedAnswer !== answer) {
          const reply = await packets(offer, answer);
          if (closed) return;
          prepared = reply.frames;
          savedAnswer = answer;
          onSecret(reply.secret);
        }
        if (closed) return;
        function playPart(index) {
          if (closed) return;
          if (index === prepared.length) {
            transmitting = false;
            status('sent', '신호음을 보냈어요. PC에서 응답을 못 받으면 다시 보내 주세요.');
            return;
          }
          try {
            const wave = module.encode(instance, prepared[index], module.ProtocolId.GGWAVE_PROTOCOL_AUDIBLE_FASTEST, 35);
            if (!wave.byteLength || wave.byteLength % 4) throw Error();
            const buffer = context.createBuffer(1, wave.byteLength / 4, sampleRate);
            buffer.copyToChannel(new Float32Array(bytes(wave).slice().buffer), 0);
            const node = context.createBufferSource();
            playing = node; node.buffer = buffer;
            node.connect(context.destination);
            node.onended = () => { node.disconnect(); playing = null; playPart(index + 1); };
            status('playing', '응답 신호음 보내는 중 · ' + (index + 1) + '/' + prepared.length);
            node.start(context.currentTime + 0.25);
          } catch {
            stopPlayback(); transmitting = false;
            status('sendError', '소리를 재생하지 못했어요. 스피커 출력을 확인하고 다시 보내 주세요.');
          }
        }
        playPart(0);
      } catch (error) {
        transmitting = false;
        if (!closed) status('sendError', error.message || '신호음을 다시 보내 주세요.');
      }
    }
    return { resume, listen, send, close };
  }
  return { channel };
})();
