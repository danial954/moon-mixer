// Classic worker: MP3 encoding with lamejs (LGPL, vendor/lame.min.js).
/* global lamejs */
importScripts('../../vendor/lame.min.js');
let enc = null, channels = 2;
const BLOCK = 1152 * 16;

function toInt16(f) {
  const o = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) {
    let v = f[i] * 32767 + (Math.random() - Math.random());
    o[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
  }
  return o;
}

onmessage = (e) => {
  const m = e.data;
  try {
    if (m.type === 'init') {
      channels = m.channels;
      enc = new lamejs.Mp3Encoder(m.channels, m.sampleRate, m.kbps);
      postMessage({ type: 'ready' });
    } else if (m.type === 'data') {
      const L = toInt16(m.left), R = m.right ? toInt16(m.right) : null;
      const parts = [];
      for (let i = 0; i < L.length; i += BLOCK) {
        const l = L.subarray(i, i + BLOCK);
        const out = channels === 2 ? enc.encodeBuffer(l, R.subarray(i, i + BLOCK)) : enc.encodeBuffer(l);
        if (out.length) parts.push(new Uint8Array(out));
      }
      const data = concat(parts);
      postMessage({ type: 'chunk', data }, [data.buffer]);
    } else if (m.type === 'flush') {
      const data = new Uint8Array(enc.flush());
      enc = null;
      postMessage({ type: 'done', data }, [data.buffer]);
    }
  } catch (err) {
    postMessage({ type: 'error', message: String(err && err.message || err) });
  }
};

function concat(parts) {
  let n = 0; for (const p of parts) n += p.length;
  const o = new Uint8Array(n); let k = 0;
  for (const p of parts) { o.set(p, k); k += p.length; }
  return o;
}
