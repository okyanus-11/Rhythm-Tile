/**
 * beat-detector.js
 * Pure signal-processing functions: onset picking, tempo estimation, beat
 * tracking and metre. No DOM or Web Audio access, so the same source runs in
 * a Web Worker, on the main thread, or in a test harness.
 *
 * The whole module is one self-contained factory because audio-analyzer.js
 * serialises it into the worker with Function.prototype.toString().
 */
(function (root) {
  'use strict';

  root.MP = root.MP || {};

  root.MP.createBeatDetector = function createBeatDetector() {
    /** Centred moving average with O(n) running sum. */
    function movingMean(x, before, after) {
      const n = x.length;
      const sum = new Float64Array(n + 1);
      for (let i = 0; i < n; i++) sum[i + 1] = sum[i] + x[i];
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const a = Math.max(0, i - before);
        const b = Math.min(n, i + after + 1);
        out[i] = (sum[b] - sum[a]) / (b - a);
      }
      return out;
    }

    function gaussianSmooth(x, sigma) {
      const r = Math.max(1, Math.ceil(sigma * 3));
      const k = [];
      let ks = 0;
      for (let i = -r; i <= r; i++) {
        const v = Math.exp(-0.5 * (i / sigma) * (i / sigma));
        k.push(v);
        ks += v;
      }
      const out = new Float32Array(x.length);
      for (let i = 0; i < x.length; i++) {
        let s = 0;
        for (let j = -r; j <= r; j++) {
          const q = i + j;
          if (q >= 0 && q < x.length) s += x[q] * k[j + r];
        }
        out[i] = s / ks;
      }
      return out;
    }

    function percentile(x, p) {
      if (!x.length) return 0;
      const s = Float32Array.from(x).sort();
      return s[Math.min(s.length - 1, Math.max(0, Math.floor(p * (s.length - 1))))];
    }

    function sampleAt(x, pos) {
      const i = Math.floor(pos);
      if (i < 0 || i + 1 >= x.length) return 0;
      const f = pos - i;
      return x[i] * (1 - f) + x[i + 1] * f;
    }

    /**
     * Peak-pick the spectral-flux envelope with an adaptive threshold.
     * @returns {{frame:number, strength:number}[]}
     */
    function detectOnsets(flux, silent, fps) {
      const n = flux.length;
      const mean = movingMean(flux, Math.round(0.16 * fps), Math.round(0.1 * fps));
      const reach = Math.max(1, Math.round(0.032 * fps));
      const minGap = Math.round(0.055 * fps);
      const global = percentile(flux, 0.97) || 1e-6;
      const delta = global * 0.07;

      // Local reference level: loudest flux in ~1 s blocks, smoothed over ~8 s,
      // so a quiet verse still yields clear onsets beside a loud chorus.
      const block = Math.round(fps);
      const blocks = Math.ceil(n / block);
      const peaks = new Float32Array(blocks);
      for (let b = 0; b < blocks; b++) {
        let m = 0;
        for (let i = b * block; i < Math.min(n, (b + 1) * block); i++) if (flux[i] > m) m = flux[i];
        peaks[b] = m;
      }
      const local = movingMean(peaks, 4, 4);

      const onsets = [];
      let last = -1e9;
      for (let i = 1; i < n - 1; i++) {
        const v = flux[i];
        if (v <= mean[i] * 1.25 + delta || silent[i]) continue;
        let isPeak = true;
        for (let j = Math.max(0, i - reach); j <= Math.min(n - 1, i + reach); j++) {
          if (flux[j] > v || (flux[j] === v && j < i)) { isPeak = false; break; }
        }
        if (!isPeak) continue;
        const ref = 0.65 * local[Math.min(blocks - 1, Math.floor(i / block))] + 0.35 * global;
        const strength = Math.min(1.5, (v - mean[i]) / (ref + 1e-9));
        if (i - last < minGap) {
          const prev = onsets[onsets.length - 1];
          if (strength > prev.strength) { prev.frame = i; prev.strength = strength; last = i; }
          continue;
        }
        // Parabolic interpolation gives sub-frame timing.
        const a = flux[i - 1], c = flux[i + 1];
        const den = a - 2 * v + c;
        const shift = den < 0 ? 0.5 * (a - c) / den : 0;
        onsets.push({ frame: i + Math.max(-0.5, Math.min(0.5, shift)), strength });
        last = i;
      }
      return onsets;
    }

    /** Autocorrelation + harmonic comb + log-normal tempo prior. */
    function estimateTempo(env, fps) {
      const n = env.length;
      const maxLag = Math.min(n - 1, Math.round(fps * 60 / 50 * 4) + 2);
      const acf = new Float32Array(maxLag + 1);
      for (let lag = 0; lag <= maxLag; lag++) {
        let s = 0;
        for (let i = lag; i < n; i++) s += env[i] * env[i - lag];
        acf[lag] = s / (n - lag);
      }
      const zero = acf[0] || 1;
      let best = { bpm: 120, score: -Infinity };
      let total = 0, count = 0;
      const curve = [];
      for (let bpm = 55; bpm <= 210; bpm += 0.25) {
        const lag = fps * 60 / bpm;
        let s = 0, w = 0;
        for (let m = 1; m <= 4; m++) {
          if (lag * m >= maxLag) break;
          const wm = 1 / Math.sqrt(m);
          // Look slightly either side: real beats jitter by a frame or two.
          let peak = -Infinity;
          for (let d = -m; d <= m; d++) peak = Math.max(peak, sampleAt(acf, lag * m + d));
          s += wm * peak;
          w += wm;
        }
        // Subdivisions should also carry energy, which separates a real beat
        // from a half-tempo alias.
        const half = sampleAt(acf, lag / 2);
        const raw = (s / Math.max(w, 1e-9) + 0.3 * half) / zero;
        const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 118) / 0.75, 2));
        const score = raw * prior;
        curve.push(score);
        total += score; count++;
        if (score > best.score) best = { bpm, score };
      }
      const mean = total / Math.max(1, count);
      const confidence = Math.max(0, Math.min(1, best.score * 1.6)) *
        (best.score > mean ? 1 : 0.5);
      return { bpm: best.bpm, confidence };
    }

    /** Narrow the tempo with a Fourier probe of the whole envelope. */
    function refineTempo(env, fps, bpm) {
      let best = bpm, bestMag = -1;
      const span = 0.03;
      const seconds = env.length / fps;
      const step = Math.max(0.01, 60 / seconds / 8);
      for (let b = bpm * (1 - span); b <= bpm * (1 + span); b += step) {
        let mag = 0;
        for (const h of [1, 2]) {
          const w = 2 * Math.PI * h * b / 60 / fps;
          const cw = Math.cos(w), sw = Math.sin(w);
          let c = 1, s = 0, re = 0, im = 0;
          for (let i = 0; i < env.length; i++) {
            re += env[i] * c; im += env[i] * s;
            const t = c * cw - s * sw;
            s = s * cw + c * sw; c = t;
          }
          mag += Math.sqrt(re * re + im * im) / h;
        }
        if (mag > bestMag) { bestMag = mag; best = b; }
      }
      return best;
    }

    /** Dynamic-programming beat tracker (after Ellis, 2007). */
    function trackBeats(env, fps, bpm) {
      const period = fps * 60 / bpm;
      let sd = 0;
      for (let i = 0; i < env.length; i++) sd += env[i] * env[i];
      sd = Math.sqrt(sd / Math.max(1, env.length)) || 1;
      const local = gaussianSmooth(env, Math.max(1, period / 32));
      for (let i = 0; i < local.length; i++) local[i] /= sd;

      const n = local.length;
      const score = new Float32Array(n);
      const back = new Int32Array(n).fill(-1);
      const lo = Math.round(period * 0.5), hi = Math.round(period * 2);
      const tight = 110;
      const penalty = new Float32Array(hi + 1);
      for (let d = lo; d <= hi; d++) penalty[d] = tight * Math.pow(Math.log(d / period), 2);
      for (let i = 0; i < n; i++) {
        let best = 0, bi = -1;
        for (let d = lo; d <= hi && d <= i; d++) {
          const s = score[i - d] - penalty[d];
          if (s > best) { best = s; bi = i - d; }
        }
        score[i] = local[i] + best;
        back[i] = bi;
      }
      let end = n - 1, top = -Infinity;
      for (let i = Math.max(0, n - Math.round(period * 1.5)); i < n; i++) {
        if (score[i] > top) { top = score[i]; end = i; }
      }
      const beats = [];
      for (let i = end; i >= 0; i = back[i]) beats.push(i);
      beats.reverse();

      // Strict grid by robust regression. Produced music is usually on a
      // perfectly regular grid, and a fitted line beats per-beat jitter.
      const fit = fitGrid(beats, local);
      if (fit) {
        const grid = [];
        for (let k = Math.ceil(-fit.a / fit.b); fit.a + fit.b * k < n; k++) grid.push(fit.a + fit.b * k);
        const mean = (list) => list.reduce((s, f) => s + sampleAt(local, f), 0) / Math.max(1, list.length);
        if (grid.length > 4 && mean(grid) >= 0.9 * mean(beats)) {
          return { beats: grid, steady: true, period: fit.b };
        }
      }
      // Extend a flexible beat list to cover the head and tail of the song.
      while (beats.length && beats[0] - period > 0) beats.unshift(beats[0] - period);
      while (beats.length && beats[beats.length - 1] + period < n) beats.push(beats[beats.length - 1] + period);
      return { beats, steady: false, period };
    }

    function fitGrid(beats, local) {
      if (beats.length < 8) return null;
      let keep = beats.map((f, k) => ({ k, f, w: Math.max(0.01, sampleAt(local, f)) }));
      let a = 0, b = 0;
      for (let pass = 0; pass < 4; pass++) {
        let sw = 0, sk = 0, sf = 0, skk = 0, skf = 0;
        for (const p of keep) {
          sw += p.w; sk += p.w * p.k; sf += p.w * p.f; skk += p.w * p.k * p.k; skf += p.w * p.k * p.f;
        }
        const den = sw * skk - sk * sk;
        if (!den) return null;
        b = (sw * skf - sk * sf) / den;
        a = (sf - b * sk) / sw;
        const res = keep.map((p) => Math.abs(p.f - a - b * p.k));
        const limit = Math.max(2, percentile(res, 0.85) * 1.1);
        const next = keep.filter((p, i) => res[i] <= limit);
        if (next.length < 8) break;
        keep = next;
      }
      return b > 0 ? { a, b } : null;
    }

    /**
     * Choose beats-per-bar (3 or 4) and the downbeat phase from bass accents
     * and harmonic change.
     */
    function findDownbeats(accent) {
      const n = accent.length;
      let best = { beatsPerBar: 4, phase: 0, contrast: -Infinity };
      if (n < 12) return { beatsPerBar: 4, phase: 0 };
      const mean = accent.reduce((s, v) => s + v, 0) / n;
      for (const m of [4, 3]) {
        for (let p = 0; p < m; p++) {
          let s = 0, c = 0;
          for (let i = p; i < n; i += m) { s += accent[i]; c++; }
          // Triple metre needs clearly stronger evidence than common time.
          const contrast = (s / c - mean) * (m === 3 ? 0.7 : 1);
          if (contrast > best.contrast) best = { beatsPerBar: m, phase: p, contrast };
        }
      }
      return { beatsPerBar: best.beatsPerBar, phase: best.phase };
    }

    return {
      movingMean, gaussianSmooth, percentile, sampleAt,
      detectOnsets, estimateTempo, refineTempo, trackBeats, findDownbeats
    };
  };
})(typeof self !== 'undefined' ? self : globalThis);
