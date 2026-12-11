// Manual offer/answer exchange keeps discovery and data transfer usable without an internet route.
window.QuokkaNearby = (() => {
  const prefix = 'QQ1.';
  const limit = 12 * 1024 * 1024;
  const encoder = new TextEncoder(), decoder = new TextDecoder();
  function encode(description) {
    const compressed = QuokkaTools.deflateSync(encoder.encode(JSON.stringify(description)), { level: 9 });
    return prefix + btoa(String.fromCharCode(...compressed));
  }
  function decode(value, type) {
    const text = value.trim();
    if (!text.startsWith(prefix) || text.length > 16000) throw Error('쿼카의 연결 코드를 확인해 주세요.');
    try {
      const bytes = Uint8Array.from(atob(text.slice(prefix.length)), c => c.charCodeAt(0));
      const buffer = QuokkaTools.inflateSync(bytes, { out: new Uint8Array(32000) });
      const data = JSON.parse(decoder.decode(buffer));
      if (data.type !== type || typeof data.sdp !== 'string' || !data.sdp.startsWith('v=0')) throw Error();
      return { type, sdp: data.sdp };
    } catch { throw Error(type === 'offer' ? '연결을 만든 기기의 요청 QR을 읽어 주세요.' : '참여 기기의 응답 QR을 읽어 주세요.'); }
  }
  function commonBasis(a, b) {
    const shared = a.anchors.find(x => b.anchors.some(y => x.id === y.id));
    if (shared && !(a.revision === b.revision && a.revision > shared.revision && a.basis && b.basis)) return shared.basis;
    // Both clients descend from the same account's revision sequence.
    const older = (a.revision || 0) <= (b.revision || 0) ? a : b;
    return older.basis;
  }

  function session({ owner, store, normalize, update }) {
    if (!window.RTCPeerConnection) throw Error('이 브라우저에서 기기 직접 연결을 사용할 수 없어요.');
    const pc = new RTCPeerConnection({ iceServers: [] });
    let dc, other, role, localOK = false, otherOK = false, ended = false, stage = 'pair', timer;
    let soundKey = '';
    let keep = false, linked = false, round = 0, disconnectTimer;
    let incomingFrame, localSnapshot, remoteSnapshot, result, anchor, anchorRevision, expected, outgoing = Promise.resolve();
    const delay = ms => new Promise(done => setTimeout(done, ms));
    function stop() {
      if (ended) return;
      ended = true; soundKey = '';
      clearTimeout(timer);
      clearTimeout(disconnectTimer);
      if (dc) dc.close();
      pc.close();
      incomingFrame = localSnapshot = remoteSnapshot = result = null;
    }
    function fail(err) {
      if (ended) return;
      // WebKit can close SCTP with an error after both sides have durably saved.
      if (stage === 'done') { stop(); return; }
      update({ step: 'error', linked: false, interrupted: false, result: null, signal: null, code: null,
        error: err?.message || '연결이 끊겼어요. 두 기기를 다시 연결해 주세요.' });
      stop();
    }
    function deadline(ms, message) {
      clearTimeout(timer);
      timer = setTimeout(() => fail(Error(message)), ms);
    }
    function send(value) {
      const write = async () => {
        const bytes = encoder.encode(JSON.stringify(value));
        if (bytes.length > limit) throw Error('기록이 한 번에 보낼 수 있는 크기를 넘었어요.');
        if (ended || dc?.readyState !== 'open') throw Error('기기 연결이 닫혔어요.');
        dc.send(String(bytes.length));
        let lastProgress = Date.now();
        for (let pos = 0; pos < bytes.length; pos += 12000) {
          while (!ended && dc.readyState === 'open' && dc.bufferedAmount > 128000) {
            if (Date.now() - lastProgress > 30000) throw Error('전송이 멈췄어요. 기기를 다시 연결해 주세요.');
            await delay(10);
          }
          if (ended || dc.readyState !== 'open') throw Error('기기 연결이 닫혔어요.');
          dc.send(bytes.subarray(pos, pos + 12000));
          lastProgress = Date.now();
        }
      };
      outgoing = outgoing.then(write);
      outgoing.catch(fail);
      return outgoing;
    }
    function checkPayload(raw) {
      if (!raw || typeof raw !== 'object' || !['folders','quests','heroNotes','quokkaQnaList','projects',
          'countdowns','timelineItems'].every(k => Array.isArray(raw[k])) ||
          !['dayNotes','dailyDiaries'].every(k => raw[k] && typeof raw[k] === 'object' && !Array.isArray(raw[k])) ||
          !Object.values(raw.dayNotes).every(Array.isArray) || !Object.values(raw.dailyDiaries).every(v => typeof v === 'string')) {
        throw Error('상대 기기의 기록 형식을 읽을 수 없어요.');
      }
      return normalize(raw);
    }
    function startExchange() {
      if (!localOK || !otherOK || stage !== 'confirm') return;
      linked = keep;
      soundKey = '';
      beginRound(1);
    }
    function ready(patch) {
      localSnapshot = remoteSnapshot = result = expected = anchor = null;
      stage = 'ready';
      update({ step: 'ready', result: null, waitingForChoice: false, notice: '', ...patch });
    }
    // A local edit or a full device can interrupt one exchange without invalidating the pairing.
    function withStore(action) {
      try { return action(); }
      catch (error) {
        if (!linked) throw error;
        send({ type: 'pause', round });
        ready({ notice: error.message || '기록을 확인한 뒤 다시 동기화해 주세요.' });
        return null;
      }
    }
    function beginRound(number) {
      round = number;
      stage = 'exchange';
      update({ step: 'working', linked, notice: '', result: null, signal: null, code: null,
        text: '두 기기의 기록을 비교하고 있어요…' });
      localSnapshot = withStore(() => store.peerSnapshot(other));
      if (!localSnapshot) return;
      expected = QuokkaMerge.hash(localSnapshot.payload);
      if (role === 'guest') send({ type: 'snapshot', round, ...localSnapshot, anchors: localSnapshot.anchors.map(({ id }) => ({ id })) });
    }
    function syncAgain() {
      if (ended || !linked || stage !== 'ready') return;
      if (role === 'host') {
        send({ type: 'begin', round: round + 1 });
        beginRound(round + 1);
      } else {
        stage = 'requesting';
        update({ step: 'working', notice: '', text: '상대 기기에 동기화를 요청했어요…' });
        send({ type: 'request', after: round });
      }
    }
    function propose() {
      stage = 'commit';
      anchor = crypto.randomUUID();
      anchorRevision = Math.max(localSnapshot.revision || 0, remoteSnapshot.revision || 0);
      update({ step: 'working', text: '합친 기록을 상대 기기에 저장하고 있어요…' });
      const unchanged = withStore(() => {
        if (QuokkaMerge.hash(store.peerSnapshot(other).payload) !== expected) throw Error('기록이 바뀌었어요. 최신 기록으로 다시 동기화해 주세요.');
        return true;
      });
      if (unchanged) send({ type: 'result', round, payload: result.payload, anchor, anchorRevision });
    }
    function finish() {
      if (linked) { ready({ lastSync: Date.now() }); return; }
      stage = 'done';
      update({ step: 'done' });
      // The guest closes after receiving the final acknowledgement.
    }
    function fingerprints() {
      const values = [pc.localDescription, pc.remoteDescription].map(desc =>
        desc.sdp.match(/^a=fingerprint:sha-256 ([0-9A-F:]+)\r?$/im)?.[1]?.toUpperCase());
      if (values.some(s => !s)) throw Error('연결 확인 번호를 만들 수 없어요.');
      return values.sort().join('|');
    }
    function proof(senderRole, identity) {
      return QuokkaTools.sha256.hmac(soundKey, JSON.stringify(['quokka-audio-v1', senderRole, owner, identity]));
    }
    function receive(m) {
      if (linked) {
        if (m.type === 'request' && role === 'host') {
          if (m.after === round && stage === 'ready') syncAgain();
          return;
        }
        if (m.type === 'begin' && role === 'guest' && ['ready', 'requesting'].includes(stage) && m.round === round + 1) {
          beginRound(m.round);
          return;
        }
        // Two clicks can cross in transit. The host assigns each new exchange its number.
        if (!Number.isSafeInteger(m.round) || m.round > round) throw Error('동기화 순서를 확인할 수 없어요. 다시 연결해 주세요.');
        if (m.round < round || ['ready', 'requesting'].includes(stage)) return;
        if (m.type === 'pause') { ready({ notice: '상대 기기에서 이번 동기화를 멈췄어요. 기록을 확인한 뒤 다시 시도해 주세요.' }); return; }
        if (m.type === 'choices-pending' && role === 'guest' && stage === 'exchange') {
          update({ waitingForChoice: true, text: '연결을 만든 기기에서 충돌 항목을 선택해 주세요.' });
          return;
        }
      }
      if (m.type === 'hello' && !other && stage === 'pair') {
        if (m.owner !== owner || typeof m.device !== 'string' || !/^[a-f0-9-]{36}$/i.test(m.device) || m.device === store.device) {
          throw Error('같은 쿼카 계정으로 로그인한 서로 다른 두 기기를 연결해 주세요.');
        }
        other = m.device;
        keep = m.repeatSync === 1;
        const labels = { iphone: '아이폰', ipad: '아이패드', android: '안드로이드', pc: 'PC' };
        update({ peer: Object.hasOwn(labels, m.kind) ? labels[m.kind] : '근처 기기' });
        const identity = fingerprints();
        stage = 'confirm';
        // Both sides must prove they know the one-time secret that existed only in
        // the sealed sound reply. Bind roles, owner and DTLS endpoints to that proof.
        if (soundKey && m.soundProof) {
          if (m.soundProof !== proof(role === 'host' ? 'guest' : 'host', identity)) throw Error('응답 신호음이 일치하지 않아요. 다시 연결해 주세요.');
          localOK = true;
          update({ step: 'working', text: '근처 기기를 확인했어요. 기록을 합치고 있어요…' });
          send({ type: 'ok' });
        } else {
          const code = String(parseInt(QuokkaTools.sha256(identity).slice(0, 12), 16) % 1000000).padStart(6, '0');
          update({ step: 'confirm', code });
        }
      } else if (m.type === 'ok' && stage === 'confirm') {
        otherOK = true;
        startExchange();
      } else if (m.type === 'snapshot' && role === 'host' && stage === 'exchange') {
        m.payload = checkPayload(m.payload);
        if (!Array.isArray(m.anchors)) throw Error('기기 버전을 확인해 주세요.');
        remoteSnapshot = m;
        result = QuokkaMerge.merge(commonBasis(localSnapshot, remoteSnapshot), localSnapshot.payload, m.payload);
        if (result.conflicts.length) {
          stage = 'choices';
          if (linked) send({ type: 'choices-pending', round });
          update({ step: 'choices', result });
        } else propose();
      } else if (m.type === 'result' && role === 'guest' && stage === 'exchange') {
        const payload = checkPayload(m.payload);
        if (typeof m.anchor !== 'string' || m.anchor.length !== 36) throw Error('동기화 응답을 확인해 주세요.');
        withStore(() => store.applyPeer(other, expected, payload, m.anchor, m.anchorRevision));
        if (stage === 'ready') return;
        stage = 'saved';
        update({ step: 'working', waitingForChoice: false, text: '이 기기에 저장했어요. 상대 기기의 저장을 확인하고 있어요…' });
        send({ type: 'saved', round, anchor: m.anchor });
      } else if (m.type === 'saved' && role === 'host' && stage === 'commit' && m.anchor === anchor) {
        withStore(() => store.applyPeer(other, expected, result.payload, anchor, anchorRevision));
        if (stage === 'ready') return;
        send({ type: 'complete', round });
        finish();
      } else if (m.type === 'complete' && role === 'guest' && stage === 'saved') {
        finish();
        if (!linked) stop();
      } else throw Error('동기화 순서가 달라졌어요. 기기를 다시 연결해 주세요.');
    }
    function attach(channel) {
      if (dc || channel.label !== 'quokka-archive-v1') { channel.close(); return; }
      dc = channel;
      dc.binaryType = 'arraybuffer';
      dc.onopen = () => {
        clearTimeout(timer);
        try {
          const ua = globalThis.navigator?.userAgent || '';
          const kind = /iPhone|iPod/.test(ua) ? 'iphone' : /iPad/.test(ua) ? 'ipad' : /Android/.test(ua) ? 'android' : 'pc';
          send({ type: 'hello', owner, device: store.device, repeatSync: 1, kind,
            soundProof: soundKey ? proof(role, fingerprints()) : undefined });
        } catch (error) { fail(error); }
      };
      dc.onmessage = event => {
        if (ended) return;
        try {
          if (typeof event.data === 'string') {
            const n = Number(event.data);
            if (incomingFrame || !Number.isSafeInteger(n) || n < 1 || n > limit) throw Error('잘못된 전송 크기예요.');
            incomingFrame = { data: new Uint8Array(n), offset: 0 };
          } else {
            const chunk = new Uint8Array(event.data);
            if (!incomingFrame || !chunk.length || chunk.length > 12000) throw Error('전송 형식이 맞지 않아요.');
            incomingFrame.data.set(chunk, incomingFrame.offset);
            incomingFrame.offset += chunk.length;
            if (incomingFrame.offset === incomingFrame.data.length) {
              const message = JSON.parse(decoder.decode(incomingFrame.data));
              incomingFrame = null;
              receive(message);
            }
          }
        } catch (err) { fail(err); }
      };
      dc.onclose = () => { if (stage !== 'done') fail(Error('상대 기기 연결이 닫혔어요. 두 화면을 열고 다시 연결해 주세요.')); else stop(); };
      dc.onerror = () => fail(Error('근처 기기 연결이 끊겼어요. 두 화면을 열고 다시 연결해 주세요.'));
    }
    pc.ondatachannel = event => attach(event.channel);
    pc.oniceconnectionstatechange = pc.onconnectionstatechange = () => {
      if (ended) return;
      const states = [pc.connectionState, pc.iceConnectionState];
      const lost = () => fail(Error('두 기기의 Wi-Fi 연결을 확인하고 다시 연결해 주세요.'));
      if (states.includes('failed')) return lost();
      if (states.includes('disconnected')) {
        if (!disconnectTimer) {
          update({ interrupted: true });
          disconnectTimer = setTimeout(lost, 10000);
        }
      } else if (disconnectTimer) {
        clearTimeout(disconnectTimer); disconnectTimer = null;
        update({ interrupted: false });
      }
    };
    async function signal(type) {
      await pc.setLocalDescription(type === 'offer' ? await pc.createOffer() : await pc.createAnswer());
      const until = Date.now() + 8000;
      while (!ended && pc.iceGatheringState !== 'complete' && Date.now() < until) await delay(80);
      if (ended) return;
      const desc = pc.localDescription;
      if (!/^a=candidate:/m.test(desc.sdp)) throw Error('기기 연결 주소를 찾지 못했어요. 로컬 네트워크 접근과 Wi-Fi를 확인해 주세요.');
      const text = encode({ type, sdp: desc.sdp });
      update({ step: type, signal: text });
      deadline(180000, '연결 코드가 만료됐어요. 두 기기를 다시 연결해 주세요.');
    }
    return {
      async host() { role = 'host'; attach(pc.createDataChannel('quokka-archive-v1')); await signal('offer'); },
      async join(code) { role = 'guest'; await pc.setRemoteDescription(decode(code, 'offer')); await signal('answer'); },
      setSoundKey(key) { if (!ended && role === 'guest' && stage === 'pair') soundKey = key; },
      async answer(code, key = '') {
        soundKey = key;
        await pc.setRemoteDescription(decode(code, 'answer'));
        if (stage === 'pair') update({ step: 'working', text: '근처 기기에 연결하고 있어요…' });
        if (stage === 'pair') deadline(25000, '직접 연결되지 않았어요. 두 기기가 서로 통신할 수 있는 Wi-Fi에서 다시 시도해 주세요.');
      },
      confirm() {
        if (stage !== 'confirm' || localOK) return;
        localOK = true;
        update({ confirmed: true });
        send({ type: 'ok' });
        try { startExchange(); } catch (err) { fail(err); }
      },
      choose(conflict, incoming) {
        if (stage !== 'choices' || !result.conflicts.includes(conflict)) return;
        result = { payload: QuokkaMerge.choose(result.payload, conflict, incoming),
          conflicts: result.conflicts.filter(c => c !== conflict) };
        if (result.conflicts.length) update({ step: 'choices', result });
        else { try { propose(); } catch (err) { fail(err); } }
      },
      get linked() { return linked && !ended; },
      syncAgain, stop, fail
    };
  }
  return { session, encode, decode };
})();
