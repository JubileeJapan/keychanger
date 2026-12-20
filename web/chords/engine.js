/* 코드 따기 엔진 — 소리에서 박자·키·코드 진행을 찾아요 (브라우저/Node 공용, 서버 없음)
 *
 * 흐름: 소리(11025Hz 모노) → 프레임마다 스펙트럼 피크 → 크로마(12음)·베이스 크로마·온셋
 *       → 템포/박 찾기(동적 계획법) → 박마다 평균 → 키 추정 → 코드 후보 점수 → 비터비로 매끄럽게
 *       → 마디로 묶기
 */
(function (root) {
  'use strict';
  const SR = 11025, N = 4096, NO = 1024, HOP = 512, NB = 8192;
  const FPS = SR / HOP;
  const P = { longBass: true, comp: 50, bassHi: 260, bassTilt: 1, bassW: 0.1, lam: 0.15, sus: 0.03, slash3: 0.035, slash5: 0.05, kbDia: 0.05, kbSus: 0.02, hiCut: 1000, peakThr: 0.02, compMode: 'log' };

  // ---------- FFT (radix-2, 실수 입력) ----------
  function makeFFT(n) {
    const lev = Math.log2(n) | 0, rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) { let r = 0, x = i; for (let j = 0; j < lev; j++) { r = (r << 1) | (x & 1); x >>= 1; } rev[i] = r; }
    const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = Math.sin(2 * Math.PI * i / n); }
    const win = new Float64Array(n); for (let i = 0; i < n; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n);
    const re = new Float64Array(n), im = new Float64Array(n), mag = new Float64Array(n / 2);
    return function (buf, off) { // buf[off..off+n) → mag
      for (let i = 0; i < n; i++) { const j = rev[i]; re[j] = (buf[off + i] || 0) * win[i]; im[j] = 0; }
      for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1, step = n / size;
        for (let i = 0; i < n; i += size) for (let j = i, k = 0; j < i + half; j++, k += step) {
          const l = j + half, tr = re[l] * cos[k] + im[l] * sin[k], ti = im[l] * cos[k] - re[l] * sin[k];
          re[l] = re[j] - tr; im[l] = im[j] - ti; re[j] += tr; im[j] += ti;
        }
      }
      for (let i = 0; i < n / 2; i++) mag[i] = Math.sqrt(re[i] * re[i] + im[i] * im[i]);
      return mag;
    };
  }

  // ---------- 프레임 특징 (조금씩 넣어도 되는 스트리머) ----------
  const MAXP = 32;
  function Streamer() {
    this.buf = new Float32Array(SR * 30); this.len = 0; // 샘플 누적
    this.next = 0;           // 다음 프레임 시작 샘플(중심 = start + N/2)
    this.peaks = [];         // 프레임마다 Float32Array(MAXP*2) [f, w, ...]
    this.npk = [];
    this.onset = []; this.rms = [];
    this.fft = makeFFT(N); this.ffto = makeFFT(NO); this.fftb = makeFFT(NB);
    this.bpk = [];
    this.prevLog = null;
    this.devSum = [0, 0]; // 튜닝(원형 평균)
  }
  Streamer.prototype.push = function (x) {
    if (this.len + x.length > this.buf.length) {
      const nb = new Float32Array(Math.max(this.buf.length * 2, this.len + x.length + SR)); nb.set(this.buf.subarray(0, this.len)); this.buf = nb;
    }
    this.buf.set(x, this.len); this.len += x.length;
    while (this.next + N / 2 + NB / 2 <= this.len) { this._frame(this.next); this.next += HOP; }
  };
  Streamer.prototype.finish = function () { // 끝부분도 마저
    this.push(new Float32Array(NB));
  };
  Streamer.prototype._frame = function (s) {
    const df = SR / N;
    const mag = this.fft(this.buf, s);
    let mx = 1e-9; const kLo = Math.floor(50 / df), kHi = Math.ceil(2100 / df);
    for (let k = kLo; k <= kHi; k++) if (mag[k] > mx) mx = mag[k];
    const pk = new Float32Array(MAXP * 2); let np = 0;
    const thr = mx * P.peakThr;
    const cand = [];
    for (let k = kLo + 1; k < kHi; k++) {
      const b = mag[k]; if (b < thr || b < mag[k - 1] || b < mag[k + 1]) continue;
      const a = Math.log(mag[k - 1] + 1e-12), bb = Math.log(b + 1e-12), c = Math.log(mag[k + 1] + 1e-12);
      const den = a - 2 * bb + c; const p = den !== 0 ? 0.5 * (a - c) / den : 0;
      cand.push([(k + p) * df, b]);
    }
    cand.sort((u, v) => v[1] - u[1]);
    for (let i = 0; i < cand.length && np < MAXP; i++) {
      const f = cand[i][0], w = P.compMode === 'log' ? Math.log10(1 + P.comp * cand[i][1] / mx) : Math.pow(cand[i][1] / mx, P.comp);
      pk[np * 2] = f; pk[np * 2 + 1] = w; np++;
      if (f > 80 && f < 1500) { const m = 69 + 12 * Math.log2(f / 440); const d = (m - Math.round(m)) * 2 * Math.PI; this.devSum[0] += w * Math.cos(d); this.devSum[1] += w * Math.sin(d); }
    }
    this.peaks.push(pk); this.npk.push(np);
    // 베이스: 긴 창(8192)으로 50~260Hz 피크 → 12음
    { const db = SR / NB, mb = this.fftb(this.buf, s + N / 2 - NB / 2), bb = new Float32Array(12);
      const lo = Math.floor(45 / db), hi = Math.ceil(P.bassHi / db); let bm = 1e-9;
      for (let k = lo; k <= hi; k++) if (mb[k] > bm) bm = mb[k];
      for (let k = lo + 1; k < hi; k++) { const b = mb[k]; if (b < bm * 0.1 || b < mb[k - 1] || b < mb[k + 1]) continue;
        const a = Math.log(mb[k - 1] + 1e-12), b2 = Math.log(b + 1e-12), c = Math.log(mb[k + 1] + 1e-12), den = a - 2 * b2 + c, p = den ? 0.5 * (a - c) / den : 0;
        const f = (k + p) * db, m = 69 + 12 * Math.log2(f / 440), r = Math.round(m), d = m - r; const w = (b / bm) * Math.max(0, 1 - 4 * d * d) * Math.pow(100 / f, P.bassTilt);
        bb[((r % 12) + 12) % 12] += w; }
      this.bpk.push(bb); }
    // 온셋(짧은 창) · 음량
    const mo = this.ffto(this.buf, s + (N - NO) / 2);
    const lg = new Float32Array(NO / 2); let fl = 0;
    for (let k = 1; k < NO / 2; k++) { lg[k] = Math.log(1 + 100 * mo[k]); if (this.prevLog) { const d = lg[k] - this.prevLog[k]; if (d > 0) fl += d; } }
    this.prevLog = lg; this.onset.push(fl);
    let e = 0; const o = s + (N - NO) / 2; for (let i = 0; i < NO; i++) { const v = this.buf[o + i] || 0; e += v * v; }
    this.rms.push(Math.sqrt(e / NO));
  };
  Streamer.prototype.tuning = function () { return Math.atan2(this.devSum[1], this.devSum[0]) / (2 * Math.PI); };
  Streamer.prototype.frames = function () { return this.peaks.length; };
  Streamer.prototype.frameTime = function (i) { return (i * HOP + N / 2) / SR; };
  // 프레임 i의 크로마(12)와 베이스 크로마(12)를 더해 넣기
  Streamer.prototype.addChroma = function (i, tun, ch, ba, gain) {
    const pk = this.peaks[i], np = this.npk[i];
    for (let j = 0; j < np; j++) {
      const f = pk[j * 2], w0 = pk[j * 2 + 1] * gain;
      const m = 69 + 12 * Math.log2(f / 440) - tun, r = Math.round(m), d = m - r;
      const w = w0 * Math.max(0, 1 - 4 * d * d); if (w <= 0) continue;
      const pc = ((r % 12) + 12) % 12;
      if (f >= 95) ch[pc] += f < P.hiCut ? w : w * 0.6;
    }
    if (P.longBass) { const bb = this.bpk[i]; for (let k = 0; k < 12; k++) ba[k] += bb[k] * gain; }
    else for (let j = 0; j < np; j++) { const f = pk[j * 2]; if (f >= 50 && f < P.bassHi) { const m = 69 + 12 * Math.log2(f / 440) - tun, r = Math.round(m), d = m - r; ba[((r % 12) + 12) % 12] += pk[j * 2 + 1] * gain * Math.max(0, 1 - 4 * d * d) * Math.pow(100 / f, P.bassTilt); } }
  };

  // ---------- 박 찾기 ----------
  function beatTrack(on, opts) {
    const n = on.length; if (n < FPS * 3) return { bpm: 0, beats: [] };
    // 정규화: 이동 평균 빼기
    const o = new Float64Array(n), W = Math.round(FPS * 1.5);
    let acc = 0; const pre = new Float64Array(n + 1); for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + on[i];
    for (let i = 0; i < n; i++) { const a = Math.max(0, i - W), b = Math.min(n, i + W); o[i] = Math.max(0, on[i] - (pre[b] - pre[a]) / (b - a)); acc += o[i] * o[i]; }
    const sd = Math.sqrt(acc / n) || 1; for (let i = 0; i < n; i++) o[i] /= sd;
    // 템포: 자기상관 × 선호 템포(약 100bpm)
    let best = 0, bestLag = Math.round(FPS * 60 / 100);
    const lo = Math.floor(FPS * 60 / 200), hi = Math.ceil(FPS * 60 / 50);
    const ac = new Float64Array(hi + 2);
    for (let L = lo; L <= hi + 1; L++) { let s = 0; for (let i = L; i < n; i++) s += o[i] * o[i - L]; ac[L] = s / (n - L); }
    for (let L = lo; L <= hi; L++) {
      const bpm = 60 * FPS / L, wgt = Math.exp(-0.5 * Math.pow(Math.log2(bpm / (opts.prefer || 100)) / 0.9, 2));
      const s = (ac[L] + 0.5 * (ac[L - 1] + ac[L + 1]) + 0.5 * (ac[2 * L] || 0)) * wgt;
      if (s > best) { best = s; bestLag = L; }
    }
    // 소수점 템포(포물선)
    let P = bestLag; { const a = ac[bestLag - 1], b = ac[bestLag], c = ac[bestLag + 1]; const den = a - 2 * b + c; if (den < 0) P = bestLag + 0.5 * (a - c) / den; }
    if (opts.bpm) P = 60 * FPS / opts.bpm;
    // 동적 계획법
    const C = new Float64Array(n), back = new Int32Array(n).fill(-1), alpha = 120;
    for (let t = 0; t < n; t++) {
      let bs = 0, bi = -1;
      const a = Math.max(0, Math.floor(t - 2 * P)), b = Math.floor(t - P / 2);
      for (let u = a; u <= b; u++) { const s = C[u] - alpha * Math.pow(Math.log((t - u) / P), 2); if (bi < 0 || s > bs) { bs = s; bi = u; } }
      C[t] = o[t] + (bi >= 0 ? Math.max(0, bs) : 0); back[t] = bi >= 0 && bs > 0 ? bi : -1;
    }
    // 끝에서 가장 좋은 점부터 거꾸로
    let t = n - 1, bt = -Infinity; for (let i = Math.max(0, Math.floor(n - P)); i < n; i++) if (C[i] > bt) { bt = C[i]; t = i; }
    const bf = []; while (t >= 0) { bf.push(t); t = back[t]; }
    bf.reverse();
    // 앞뒤 빈 곳 채우기
    while (bf.length && bf[0] - P > 0) bf.unshift(bf[0] - P);
    while (bf[bf.length - 1] + P < n) bf.push(bf[bf.length - 1] + P);
    const beats = bf.map(f => (f * HOP + N / 2) / SR);
    // 실제 평균 템포
    let per = P / FPS; if (beats.length > 4) { const ds = []; for (let i = 1; i < beats.length; i++) ds.push(beats[i] - beats[i - 1]); ds.sort((x, y) => x - y); per = ds[ds.length >> 1]; }
    return { bpm: 60 / per, beats };
  }

  // ---------- 코드 사전 ----------
  const TYPES = {
    maj: { iv: [0, 4, 7], sfx: '', cost: 0 },
    min: { iv: [0, 3, 7], sfx: 'm', cost: 0 },
    '7': { iv: [0, 4, 7, 10], sfx: '7', cost: 0.035 },
    m7: { iv: [0, 3, 7, 10], sfx: 'm7', cost: 0.035 },
    maj7: { iv: [0, 4, 7, 11], sfx: 'maj7', cost: 0.04 },
    sus4: { iv: [0, 5, 7], sfx: 'sus4', cost: 0.055 },
    sus2: { iv: [0, 2, 7], sfx: 'sus2', cost: 0.08 },
    add9: { iv: [0, 2, 4, 7], sfx: 'add9', cost: 0.045 },
    dim: { iv: [0, 3, 6], sfx: 'dim', cost: 0.05 },
    m7b5: { iv: [0, 3, 6, 10], sfx: 'm7b5', cost: 0.06 },
    aug: { iv: [0, 4, 8], sfx: 'aug', cost: 0.07 }
  };
  const LEVELS = {
    simple: ['maj', 'min'],
    normal: ['maj', 'min', '7', 'm7', 'sus4', 'sus2'],
    detail: ['maj', 'min', '7', 'm7', 'maj7', 'sus4', 'sus2', 'add9', 'dim', 'm7b5', 'aug']
  };
  const HARM = [[0, 1], [0, 0.5], [7, 0.35], [0, 0.25], [4, 0.15], [7, 0.12]];
  function template(root, iv) {
    const t = new Float64Array(12);
    iv.forEach((x, i) => { const w = i === 0 ? 1.1 : (x === 10 || x === 11 || x === 2) ? 0.8 : 1; HARM.forEach(([h, a]) => { t[(root + x + h) % 12] += w * a; }); });
    return normV(t);
  }
  function normV(v) { let s = 0; for (const x of v) s += x * x; s = Math.sqrt(s) || 1; return v.map(x => x / s); }
  function dot(a, b) { let s = 0; for (let i = 0; i < 12; i++) s += a[i] * b[i]; return s; }

  // ---------- 박마다 특징 ----------
  function beatSync(st, beats, tun) {
    const nb = beats.length, out = { chroma: [], bass: [], energy: [] };
    const nf = st.frames();
    for (let b = 0; b < nb; b++) {
      const t0 = beats[b], t1 = b + 1 < nb ? beats[b + 1] : t0 + (nb > 1 ? beats[b] - beats[b - 1] : 0.5);
      const ch = new Float64Array(12), ba = new Float64Array(12); let e = 0, c = 0;
      const f0 = Math.max(0, Math.round((t0 * SR - N / 2) / HOP)), f1 = Math.min(nf, Math.round((t1 * SR - N / 2) / HOP));
      for (let f = f0; f < Math.max(f1, f0 + 1) && f < nf; f++) { st.addChroma(f, tun, ch, ba, 1); e += st.rms[f]; c++; }
      out.chroma.push(Array.from(ch)); out.bass.push(Array.from(ba)); out.energy.push(c ? e / c : 0);
    }
    return out;
  }

  // ---------- 키 ----------
  const KMAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const KMIN = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
  function corr(a, b) { const ma = a.reduce((x, y) => x + y) / 12, mb = b.reduce((x, y) => x + y) / 12; let s = 0, sa = 0, sb = 0; for (let i = 0; i < 12; i++) { s += (a[i] - ma) * (b[i] - mb); sa += (a[i] - ma) ** 2; sb += (b[i] - mb) ** 2; } return s / Math.sqrt(sa * sb || 1); }
  function estimateKey(bs) {
    const tot = new Float64Array(12);
    bs.chroma.forEach((c, i) => { const s = c.reduce((x, y) => x + y, 0) || 1; for (let k = 0; k < 12; k++) tot[k] += c[k] / s + 0.5 * (bs.bass[i][k] / ((bs.bass[i].reduce((x, y) => x + y, 0)) || 1)); });
    let best = { s: -9 };
    for (let r = 0; r < 12; r++) {
      const rot = i => tot[(i + r) % 12];
      const v = Array.from({ length: 12 }, (_, i) => rot(i));
      const sM = corr(v, KMAJ) + 0.03, sm = corr(v, KMIN);
      if (sM > best.s) best = { s: sM, root: r, minor: false };
      if (sm > best.s) best = { s: sm, root: r, minor: true };
    }
    return { root: best.root, minor: best.minor };
  }
  // 키 안에서 자주 쓰는 코드(근음 위치, 3화음 성격)
  function keyBonus(key) {
    const tonic = key.minor ? (key.root + 3) % 12 : key.root; // 나란한조 장조 기준
    const dia = { 0: 'M', 2: 'm', 4: 'm', 5: 'M', 7: 'M', 9: 'm', 11: 'd' };
    const borrowed = { 10: 'M', 2: 'M', 4: 'M', 5: 'm', 8: 'M', 9: 'M' }; // bVII, II(V/V), III(V/vi), iv, bVI, VI
    return function (root, type) {
      const deg = (root - tonic + 12) % 12;
      const q = (type === 'min' || type === 'm7') ? 'm' : (type === 'dim' || type === 'm7b5') ? 'd' : (type === 'aug') ? 'a' : 'M';
      if (dia[deg] === q) return (type === '7' && deg !== 7) ? 0.01 : P.kbDia;
      if (dia[deg] && (type === 'sus4' || type === 'sus2' || type === 'add9') ) return dia[deg] === 'M' || type !== 'add9' ? P.kbSus : 0;
      if (borrowed[deg] === q) return 0.015;
      return 0;
    };
  }

  // ---------- 코드 고르기 (비터비) ----------
  function decode(an, opts) {
    opts = opts || {};
    const level = LEVELS[opts.level || 'normal'], key = opts.key || an.key, kb = keyBonus(key);
    const states = [{ n: true }];
    for (let r = 0; r < 12; r++) for (const ty of level) {
      const iv = TYPES[ty].iv, tm = template(r, iv);
      states.push({ root: r, type: ty, bass: r, tm, cost: TYPES[ty].cost, kb: kb(r, ty) });
      if (opts.slash !== false && (ty === 'maj' || ty === 'min' || ty === '7' || ty === 'm7' || ty === 'sus4' || ty === 'maj7')) {
        const third = ty === 'sus4' ? null : iv[1];
        [third, 7, ty === '7' || ty === 'm7' ? 10 : null].forEach(x => { if (x == null) return; states.push({ root: r, type: ty, bass: (r + x) % 12, tm, cost: TYPES[ty].cost + (x === 7 ? P.slash5 : x === 10 ? P.slash5 + 0.01 : P.slash3), kb: kb(r, ty) }); });
      }
    }
    const nb = an.chroma.length, S = states.length;
    const eMed = an.energy.slice().sort((a, b) => a - b)[Math.floor(nb * 0.6)] || 1e-9;
    const lam = opts.lam == null ? P.lam : opts.lam;
    let prev = new Float64Array(S), cur = new Float64Array(S);
    const bp = []; // back pointer: -1 = 그대로, 아니면 이전 최고 상태
    for (let b = 0; b < nb; b++) {
      const cn = normV(an.chroma[b]); const bsum = an.bass[b]; let bmx = 0; for (const x of bsum) if (x > bmx) bmx = x;
      const bn = bsum.map(x => bmx > 0 ? x / bmx : 0);
      // 베이스 크기(전체 대비)가 작으면 베이스 영향 줄이기
      const quiet = an.energy[b] < eMed * 0.12;
      let bestPrev = -Infinity, bestI = 0;
      if (b > 0) for (let s = 0; s < S; s++) if (prev[s] > bestPrev) { bestPrev = prev[s]; bestI = s; }
      const ptr = new Int16Array(S);
      for (let s = 0; s < S; s++) {
        const st = states[s];
        let e;
        if (st.n) e = quiet ? 1.2 : 0.2;
        else { e = dot(cn, st.tm) - st.cost + st.kb + P.bassW * bn[st.bass] - (st.bass !== st.root ? P.bassW * bn[st.root] * 0.5 : 0); if (quiet) e -= 0.5; }
        if (b === 0) { cur[s] = e; ptr[s] = -1; continue; }
        const stay = prev[s], sw = bestPrev - lam;
        if (stay >= sw) { cur[s] = stay + e; ptr[s] = -1; } else { cur[s] = sw + e; ptr[s] = bestI; }
      }
      bp.push(ptr); const tmp = prev; prev = cur; cur = tmp;
    }
    let s = 0, bv = -Infinity; for (let i = 0; i < S; i++) if (prev[i] > bv) { bv = prev[i]; s = i; }
    const path = new Array(nb);
    for (let b = nb - 1; b >= 0; b--) { path[b] = s; const p = bp[b][s]; if (p >= 0) s = p; }
    return path.map(i => { const st = states[i]; return st.n ? null : { root: st.root, type: st.type, bass: st.bass }; });
  }

  // ---------- 이름 ----------
  const SH = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const FL = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
  function usesFlats(key) { const r = key.minor ? (key.root + 3) % 12 : key.root; return [5, 10, 3, 8, 1].includes(r) || (r === 6 && false); }
  function pcName(pc, key) { return (usesFlats(key) ? FL : SH)[((pc % 12) + 12) % 12]; }
  function chordName(c, key) {
    if (!c) return 'N.C.';
    let s = pcName(c.root, key) + TYPES[c.type].sfx;
    if (c.bass !== c.root) s += '/' + pcName(c.bass, key);
    return s;
  }
  function keyName(key) { return pcName(key.root, key) + (key.minor ? 'm' : ''); }
  function same(a, b) { return (!a && !b) || (a && b && a.root === b.root && a.type === b.type && a.bass === b.bass); }

  // ---------- 마디 ----------
  function autoMeter(path, bpm) {
    const ch = []; for (let i = 1; i < path.length; i++) if (!same(path[i], path[i - 1]) && path[i]) ch.push(i);
    if (ch.length < 3) return { bpb: 4, phase: 0 };
    let best = { s: -1 };
    for (const B of [4, 3]) for (let ph = 0; ph < B; ph++) {
      let s = 0; for (const i of ch) { const m = ((i - ph) % B + B) % B; if (m === 0) s += 1; else if (B === 4 && m === 2) s += 0.45; }
      s = s / ch.length + (B === 4 ? 0.06 : 0);
      if (s > best.s) best = { s, bpb: B, phase: ph };
    }
    // 박을 두 배로 잡았을 수도 (8분음표) → 한 마디 = 8박
    if (bpm >= 110) {
      const B2 = best.bpb * 2; let s2 = 0;
      for (let ph = best.phase; ph < B2; ph += best.bpb) { let s = 0; for (const i of ch) { const m = ((i - ph) % B2 + B2) % B2; if (m === 0) s += 1; else if (m === B2 / 2) s += 0.6; } if (s / ch.length > s2) { s2 = s / ch.length; if (s2 > 0.8) best = { s: s2, bpb: B2, phase: ph, doubled: true }; } }
    }
    return best;
  }
  function toBars(an, path, bpb, phase) {
    const beats = an.beats, bars = [];
    let start = phase % bpb; if (start > 0) start -= bpb; // 첫 마디는 못갖춘마디일 수 있음
    for (let b = start; b < path.length; b += bpb) {
      const idx = []; for (let i = b; i < b + bpb; i++) idx.push(i);
      const seg = idx.map(i => (i >= 0 && i < path.length) ? path[i] : undefined);
      const valid = seg.filter(x => x !== undefined);
      if (!valid.length) continue;
      const maj = arr => { const m = []; arr.forEach(c => { if (c === undefined) return; const f = m.find(x => same(x.c, c)); if (f) f.n++; else m.push({ c, n: 1 }); }); m.sort((x, y) => y.n - x.n); return m[0] || { c: null, n: 0 }; };
      const all = maj(seg), h = Math.floor(bpb / 2) || 1;
      const A = maj(seg.slice(0, h)), Bm = maj(seg.slice(h));
      let chords;
      if (!same(A.c, Bm.c) && A.n + Bm.n - all.n >= Math.max(1, bpb / 4)) chords = [A.c, Bm.c]; else chords = [all.c];
      const t0 = beats[Math.max(0, b)], tEnd = beats[Math.min(beats.length - 1, b + bpb)] || (beats[beats.length - 1] + 0.5);
      bars.push({ t0: b < 0 ? Math.max(0, beats[0] - (beats[1] - beats[0]) * (-b)) : t0, t1: tEnd, chords, pickup: b < 0 });
    }
    // 앞뒤 무음 마디 정리
    while (bars.length && bars[0].chords.every(c => !c)) bars.shift();
    while (bars.length && bars[bars.length - 1].chords.every(c => !c)) bars.pop();
    return bars;
  }

  // ---------- 전체 분석 ----------
  function analyze(st, opts) {
    opts = opts || {};
    const bt = opts.beats ? { bpm: opts.bpm || 100, beats: opts.beats } : beatTrack(st.onset, opts);
    const tun = st.tuning();
    const bs = beatSync(st, bt.beats, tun);
    const an = { bpm: bt.bpm, beats: bt.beats, chroma: bs.chroma, bass: bs.bass, energy: bs.energy, tuning: tun };
    an.key = estimateKey(bs);
    return an;
  }

  // ---------- 실시간: 최근 소리의 코드 ----------
  function liveChord(st, sec) {
    const nf = st.frames(); if (nf < 4) return null;
    const n = Math.min(nf, Math.round((sec || 1.2) * FPS));
    const ch = new Float64Array(12), ba = new Float64Array(12); let e = 0;
    for (let f = nf - n; f < nf; f++) { st.addChroma(f, st.tuning(), ch, ba, 1); e += st.rms[f]; }
    if (e / n < 0.004) return null;
    const cn = normV(ch); let bmx = Math.max(...ba) || 1;
    let best = null, bs = -9;
    for (let r = 0; r < 12; r++) for (const ty of ['maj', 'min', '7', 'm7', 'sus4']) {
      const s = dot(cn, template(r, TYPES[ty].iv)) - TYPES[ty].cost + 0.15 * ba[r] / bmx;
      if (s > bs) { bs = s; best = { root: r, type: ty, bass: r }; }
    }
    return best;
  }

  function transposeChord(c, k) { return c ? { root: (c.root + k + 12) % 12, type: c.type, bass: (c.bass + k + 12) % 12 } : c; }
  // 글자로 쓴 코드 → 객체 (고치기용)
  function parseChord(s) {
    s = (s || '').trim(); if (!s || /^n\.?c\.?$/i.test(s)) return null;
    const m = /^([A-G])([#b]?)(.*?)(?:\/([A-G])([#b]?))?$/.exec(s); if (!m) return undefined;
    const pc = (L, a) => (({ C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 })[L] + (a === '#' ? 1 : a === 'b' ? -1 : 0) + 12) % 12;
    const r = pc(m[1], m[2]); const q = m[3];
    let type = null; for (const [k, v] of Object.entries(TYPES)) if (v.sfx === q) type = k;
    if (type == null) { const alias = { M: 'maj', maj: 'maj', mi: 'min', min: 'min', '-': 'min', sus: 'sus4', '2': 'sus2', M7: 'maj7', 'm7b5': 'm7b5', 'ø': 'm7b5', '°': 'dim', '+': 'aug' }; type = alias[q]; }
    if (type == null) return { root: r, type: 'raw', raw: q, bass: m[4] ? pc(m[4], m[5]) : r };
    return { root: r, type, bass: m[4] ? pc(m[4], m[5]) : r };
  }
  TYPES.raw = { iv: [0], sfx: '', cost: 0 };
  function chordName2(c, key) { if (c && c.type === 'raw') { let s = pcName(c.root, key) + c.raw; if (c.bass !== c.root) s += '/' + pcName(c.bass, key); return s; } return chordName(c, key); }

  const API = { P, SR, FPS, Streamer, analyze, decode, autoMeter, toBars, chordName: chordName2, keyName, pcName, liveChord, transposeChord, parseChord, same, LEVELS, TYPES };
  if (typeof module !== 'undefined' && module.exports) module.exports = API; else root.KCE = API;
})(typeof self !== 'undefined' ? self : this);
