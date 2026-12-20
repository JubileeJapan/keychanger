// 음원 분리 — Demucs(htdemucs) AI로 보컬·드럼·베이스·그 밖의 악기를 나눠요. 이 기기 안에서 계산해요.
import * as ort from './vendor/ort/ort.webgpu.min.mjs';
import { DemucsProcessor } from './vendor/demucs/processor.js';

ort.env.wasm.wasmPaths = new URL('./vendor/ort/', import.meta.url).href;
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;

// 첫 주소가 안 되면 다음 주소에서 받아요
const MODEL_URLS = [
  'https://huggingface.co/timcsy/demucs-web-onnx/resolve/main/htdemucs_embedded.onnx',
  'https://cdn.jsdelivr.net/npm/demucs@1.0.0/htdemucs.onnx',
  'https://unpkg.com/demucs@1.0.0/htdemucs.onnx'
];
let proc = null, procEp = '';

async function getModel(url) {
  let cache = null;
  try { cache = await caches.open('kc-models'); const hit = await cache.match(url); if (hit) return await hit.arrayBuffer(); } catch (e) { cache = null; }
  const res = await fetch(url);
  if (!res.ok) throw new Error('model ' + res.status);
  const total = +res.headers.get('Content-Length') || 0;
  let buf;
  if (res.body && total) {
    const rd = res.body.getReader(), out = new Uint8Array(total); let got = 0, last = 0;
    for (;;) {
      const { done, value } = await rd.read(); if (done) break;
      if (got + value.length > out.length) throw new Error('size');
      out.set(value, got); got += value.length;
      if (got - last > 1 << 20) { last = got; postMessage({ type: 'dl', loaded: got, total }); }
    }
    buf = out.buffer.slice(0, got);
  } else buf = await res.arrayBuffer();
  if (cache) { try { await cache.put(url, new Response(buf.slice(0), { headers: { 'Content-Type': 'application/octet-stream' } })); } catch (e) {} }
  return buf;
}

async function hasGpu() {
  try { if (!('gpu' in navigator)) return false; const a = await navigator.gpu.requestAdapter(); return !!a; } catch (e) { return false; }
}

self.onmessage = async (e) => {
  const m = e.data;
  if (m.type !== 'run') return;
  try {
    const gpu = !m.forceWasm && await hasGpu();
    const ep = gpu ? 'webgpu' : 'wasm';
    if (!proc || procEp !== ep) {
      postMessage({ type: 'stage', stage: 'model' });
      let buf = null, lastErr = null;
      for (const u of (m.modelUrl ? [m.modelUrl] : MODEL_URLS)) { try { buf = await getModel(u); break; } catch (e) { lastErr = e; } }
      if (!buf) throw lastErr || new Error('model');
      postMessage({ type: 'stage', stage: 'load', ep });
      proc = new DemucsProcessor({
        ort,
        sessionOptions: { executionProviders: gpu ? ['webgpu', 'wasm'] : ['wasm'] },
        onProgress: (p) => postMessage({ type: 'prog', done: p.currentSegment, total: p.totalSegments })
      });
      await proc.loadModel(buf);
      procEp = ep;
    }
    postMessage({ type: 'stage', stage: 'run', ep: procEp });
    const r = await proc.separate(m.left, m.right);
    const out = {}, tr = [];
    for (const k of ['vocals', 'drums', 'bass', 'other']) { out[k] = { left: r[k].left, right: r[k].right }; tr.push(r[k].left.buffer, r[k].right.buffer); }
    postMessage({ type: 'done', stems: out, ep: procEp }, tr);
  } catch (err) {
    postMessage({ type: 'error', msg: String((err && err.message) || err) });
  }
};
