// 가사 따기 — Whisper 음성 인식을 이 기기 안에서 돌려요 (transformers.js, 서버 없음)
// 라이브러리는 jsDelivr에서 (버전 고정), wasm은 이 사이트에 둔 것을 써요
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';

env.backends.onnx.wasm.wasmPaths = new URL('./vendor/', import.meta.url).href;
env.backends.onnx.wasm.proxy = false;

let asr = null, cur = '';

// 노래 없는 부분에서 AI가 지어내기 쉬운 말들
const JUNK = [
  /시청해\s*주셔서\s*감사/, /구독.*좋아요/, /좋아요.*구독/, /자막\s*(제공|by)/i, /MBC|KBS|SBS\s*뉴스/, /^\s*[♪♫~\s.…-]*\s*$/,
  /ご視聴ありがとう/, /チャンネル登録/, /お疲れ様でした/,
  /thank(s| you) for watching/i, /please subscribe/i, /subtitles? by/i, /amara\.org/i, /^\s*\[?(music|applause|instrumental|음악|박수|音楽|拍手)\]?\s*$/i
];
function clean(t) {
  t = (t || '').replace(/[♪♫]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t || JUNK.some(r => r.test(t))) return '';
  // 같은 말 되풀이(AI가 멈추지 못한 경우) 줄이기
  t = t.replace(/(.{2,20}?)(?:\s*\1){3,}/g, '$1 $1');
  return t;
}

self.onmessage = async (e) => {
  const m = e.data;
  if (m.type !== 'run') return;
  try {
    if (m.local) { env.allowRemoteModels = false; env.allowLocalModels = true; env.localModelPath = m.local; }
    else { env.allowLocalModels = false; env.allowRemoteModels = true; }
    if (!asr || cur !== m.model) {
      const files = {};
      asr = await pipeline('automatic-speech-recognition', m.model, {
        dtype: 'q8', device: 'wasm',
        progress_callback: (p) => {
          if (p.status === 'progress' && p.total) {
            files[p.file] = [p.loaded, p.total];
            let a = 0, b = 0; for (const k in files) { a += files[k][0]; b += files[k][1]; }
            postMessage({ type: 'load', loaded: a, total: b });
          }
        }
      });
      cur = m.model;
    }
    postMessage({ type: 'ready' });
    // 30초씩 잘라서(조용한 곳에서 자르기) 차례로 듣기
    const x = m.audio, SR = 16000, W = 28 * SR, segs = [];
    const cuts = [0];
    while (cuts[cuts.length - 1] + W < x.length) {
      const target = cuts[cuts.length - 1] + W;
      let best = target, bestE = Infinity;
      for (let c = target - 4 * SR; c <= target; c += SR / 10) {
        let s = 0; for (let i = c; i < c + SR / 10; i++) s += x[i] * x[i];
        if (s < bestE) { bestE = s; best = c; }
      }
      cuts.push(best);
    }
    cuts.push(x.length);
    for (let i = 0; i + 1 < cuts.length; i++) {
      const a = cuts[i], b = cuts[i + 1];
      const part = x.subarray(a, b);
      let en = 0; for (let j = 0; j < part.length; j += 4) en += part[j] * part[j];
      if (en / (part.length / 4) > 1e-6) {
        const opt = { task: 'transcribe', return_timestamps: true, no_repeat_ngram_size: 4 };
        if (m.lang) opt.language = m.lang;
        const out = await asr(part, opt);
        const ch = out.chunks && out.chunks.length ? out.chunks : [{ timestamp: [0, (b - a) / SR], text: out.text }];
        for (const c of ch) {
          const t = clean(c.text); if (!t) continue;
          const s0 = a / SR + (c.timestamp[0] || 0), s1 = a / SR + (c.timestamp[1] != null ? c.timestamp[1] : (b - a) / SR);
          segs.push([s0, s1, t]);
        }
      }
      postMessage({ type: 'part', done: i + 1, total: cuts.length - 1, segs });
    }
    postMessage({ type: 'done', segs });
  } catch (err) {
    postMessage({ type: 'error', msg: String(err && err.message || err) });
  }
};
