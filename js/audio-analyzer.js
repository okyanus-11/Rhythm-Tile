/**
 * audio-analyzer.js
 * Turns decoded PCM into a musical description: onsets, beats, tempo, pitch
 * contour, band energy, silence and repeated bars.
 *
 *   AudioBuffer -> mono 22.05 kHz (OfflineAudioContext) -> Worker:
 *   STFT -> log-spaced bands -> spectral flux -> onsets -> tempo -> beats
 *   -> downbeats -> per-onset pitch and sustain -> repeated bars
 */
(function (root) {
  'use strict';

  const MP = (root.MP = root.MP || {});
  const ANALYSIS_RATE = 22050;

  /** Self-contained so it can be serialised into a worker. */
  MP.createAnalyzerCore = function createAnalyzerCore(bd) {
    const FRAME = 1024;
    const HOP = 128;
    const LAG = 4;
    const BANDS = 40;
    // Melody tracking. Chosen by a search over seven arrangements with known
    // melodies, then checked on others (see README).
    const PW = { decay: 0.75, slope: 0.03, back: 0.6, pow: 0.33, jump: 0.7, rest: 0.9, hush: 0.42, fresh: 1, fade: 0.85 };
    const DS = 4; // band spectra are kept every DS frames

    /** In-place radix-2 complex FFT with cached tables. */
    function makeFFT(n) {
      const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
      for (let i = 0; i < n / 2; i++) {
        cos[i] = Math.cos(2 * Math.PI * i / n);
        sin[i] = Math.sin(2 * Math.PI * i / n);
      }
      const rev = new Uint32Array(n);
      const bits = Math.log2(n);
      for (let i = 0; i < n; i++) {
        let r = 0;
        for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
        rev[i] = r;
      }
      return function fft(re, im) {
        for (let i = 0; i < n; i++) {
          const j = rev[i];
          if (j > i) {
            let t = re[i]; re[i] = re[j]; re[j] = t;
            t = im[i]; im[i] = im[j]; im[j] = t;
          }
        }
        for (let size = 2; size <= n; size <<= 1) {
          const half = size >> 1, step = n / size;
          for (let i = 0; i < n; i += size) {
            for (let j = 0, k = 0; j < half; j++, k += step) {
              const a = i + j, b = a + half;
              const tr = re[b] * cos[k] + im[b] * sin[k];
              const ti = im[b] * cos[k] - re[b] * sin[k];
              re[b] = re[a] - tr; im[b] = im[a] - ti;
              re[a] += tr; im[a] += ti;
            }
          }
        }
      };
    }

    function hann(n) {
      const w = new Float32Array(n);
      for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n);
      return w;
    }

    /** FFT two real frames at once; writes magnitudes into ma and mb. */
    function magnitudes2(fft, n, re, im, ma, mb) {
      fft(re, im);
      const half = n / 2;
      for (let k = 0; k < half; k++) {
        const q = k === 0 ? 0 : n - k;
        const ar = 0.5 * (re[k] + re[q]), ai = 0.5 * (im[k] - im[q]);
        const br = 0.5 * (im[k] + im[q]), bi = -0.5 * (re[k] - re[q]);
        ma[k] = Math.sqrt(ar * ar + ai * ai);
        mb[k] = Math.sqrt(br * br + bi * bi);
      }
    }

    function bandLayout(rate) {
      const edges = [];
      let prev = 1;
      for (let b = 0; b <= BANDS; b++) {
        const f = 40 * Math.pow(10500 / 40, b / BANDS);
        const bin = Math.max(b === 0 ? 1 : prev + 1, Math.round(f / rate * FRAME));
        edges.push(Math.min(FRAME / 2, bin));
        prev = bin;
      }
      return edges;
    }

    /** Stage 1: short-time spectra, energy, and band-wise spectral flux. */
    function features(x, rate, progress) {
      const frames = Math.max(1, Math.floor(x.length / HOP));
      const fps = rate / HOP;
      const fft = makeFFT(FRAME);
      const win = hann(FRAME);
      const edges = bandLayout(rate);
      const bandHz = edges.map((e) => e * rate / FRAME);

      // Loudness normalisation from the louder quarter-second blocks.
      const blk = Math.round(rate / 4);
      const levels = [];
      for (let i = 0; i + blk <= x.length; i += blk) {
        let s = 0;
        for (let j = i; j < i + blk; j++) s += x[j] * x[j];
        levels.push(Math.sqrt(s / blk));
      }
      const loud = bd.percentile(levels, 0.95);
      const gain = loud > 1e-5 ? 0.2 / loud : 1;

      const rms = new Float32Array(frames);
      const flux = new Float32Array(frames);
      const low = new Float32Array(frames);
      const high = new Float32Array(frames);
      const centroid = new Float32Array(frames);
      const bands = new Float32Array(Math.ceil(frames / DS) * BANDS);
      const ring = [];
      for (let i = 0; i <= LAG; i++) ring.push(new Float32Array(BANDS));

      const re = new Float64Array(FRAME), im = new Float64Array(FRAME);
      const mags = [new Float64Array(FRAME / 2), new Float64Array(FRAME / 2)];
      const scale = gain * 4 / FRAME;

      for (let i = 0; i < frames; i += 2) {
        const s0 = i * HOP - FRAME / 2, s1 = s0 + HOP;
        for (let j = 0; j < FRAME; j++) {
          const a = s0 + j, b = s1 + j;
          re[j] = a >= 0 && a < x.length ? x[a] * win[j] : 0;
          im[j] = b >= 0 && b < x.length ? x[b] * win[j] : 0;
        }
        magnitudes2(fft, FRAME, re, im, mags[0], mags[1]);

        for (let q = 0; q < 2 && i + q < frames; q++) {
          const f = i + q, mag = mags[q];
          const cur = ring[f % (LAG + 1)], prev = ring[(f + 1) % (LAG + 1)];
          let num = 0, den = 1e-9, total = 0, lo = 0, hi = 0;
          for (let b = 0; b < BANDS; b++) {
            let m = 0;
            for (let k = edges[b]; k < edges[b + 1]; k++) m += mag[k];
            m = m * scale / Math.sqrt(Math.max(1, edges[b + 1] - edges[b]));
            num += m * bandHz[b]; den += m;
            cur[b] = Math.log1p(60 * m);
          }
          if (f >= LAG) {
            for (let b = 0; b < BANDS; b++) {
              // Compare with the loudest neighbour band, which suppresses
              // vibrato and slides being mistaken for new notes.
              const p = Math.max(prev[b], b > 0 ? prev[b - 1] : 0, b < BANDS - 1 ? prev[b + 1] : 0);
              const plain = Math.max(0, cur[b] - prev[b]);
              const d = 0.5 * Math.max(0, cur[b] - p) + 0.5 * plain;
              total += d;
              if (bandHz[b] < 190) lo += plain;
              else if (bandHz[b] > 2600) hi += plain;
            }
          }
          flux[f] = total / BANDS; low[f] = lo; high[f] = hi;
          centroid[f] = num / den;
          if (f % DS === 0) bands.set(cur, (f / DS) * BANDS);

          let e = 0;
          const c = f * HOP;
          for (let j = Math.max(0, c - HOP); j < Math.min(x.length, c + HOP); j++) e += x[j] * x[j];
          rms[f] = Math.sqrt(e / (2 * HOP)) * gain;
        }
        if (progress && i % 4096 === 0) progress(i / frames);
      }
      return { frames, fps, rms, flux, low, high, centroid, bands, gain };
    }

    /** Runs of at least 0.35 s below the level floor. */
    function findSilence(rms, fps) {
      const smooth = bd.movingMean(rms, Math.round(0.04 * fps), Math.round(0.04 * fps));
      const floor = 0.0035;
      const mask = new Uint8Array(rms.length);
      const regions = [];
      let start = -1;
      for (let i = 0; i <= rms.length; i++) {
        const quiet = i < rms.length && smooth[i] < floor;
        if (quiet && start < 0) start = i;
        if (!quiet && start >= 0) {
          if (i - start >= 0.35 * fps) {
            regions.push([start / fps, i / fps]);
            mask.fill(1, start, i);
          }
          start = -1;
        }
      }
      return { mask, regions };
    }

    /**
     * Refine an onset to the steepest short-term energy rise nearby.
     * Spectral flux peaks late by roughly a quarter window, and how late
     * depends on the sound, so the waveform has the final word.
     */
    function refineTime(x, rate, t) {
      const b = 32;
      const from = Math.max(0, Math.floor((t - 0.045) * rate));
      const blocks = Math.floor(0.075 * rate / b);
      const env = [];
      for (let i = 0; i < blocks; i++) {
        let s = 0;
        const o = from + i * b;
        for (let j = o + 1; j < Math.min(x.length, o + b); j++) {
          const d = x[j] - 0.9 * x[j - 1]; // pre-emphasis favours attacks
          s += d * d;
        }
        env.push(Math.log(s / b + 1e-9));
      }
      let best = 0, at = -1;
      for (let i = 6; i < env.length - 4; i++) {
        const before = (env[i - 1] + env[i - 2] + env[i - 3] + env[i - 4] + env[i - 5] + env[i - 6]) / 6;
        const after = (env[i] + env[i + 1] + env[i + 2] + env[i + 3]) / 4;
        if (after - before > best) { best = after - before; at = i; }
      }
      return best > 0.5 ? (from + at * b) / rate : null;
    }

    /** Dominant new pitch and sustain length for each onset. */
    function describeOnsets(x, rate, onsets, feat, progress) {
      const N = 4096;
      const fft = makeFFT(N), win = hann(N);
      const re = new Float64Array(N), im = new Float64Array(N);
      const post = new Float64Array(N / 2), pre = new Float64Array(N / 2);
      const diff = new Float64Array(N / 2);
      for (let o = 0; o < onsets.length; o++) {
        const on = onsets[o];
        const s = Math.round(on.t * rate);
        for (let j = 0; j < N; j++) {
          const a = s + j, b = s - N + j;
          re[j] = a >= 0 && a < x.length ? x[a] * win[j] : 0;
          im[j] = b >= 0 && b < x.length ? x[b] * win[j] : 0;
        }
        magnitudes2(fft, N, re, im, post, pre);
        for (let k = 0; k < N / 2; k++) diff[k] = Math.sqrt(Math.max(0, post[k] - 0.8 * pre[k]));
        let best = 0, second = 0, midi = 60;
        for (let m = 43; m <= 91; m++) {
          const f = 440 * Math.pow(2, (m - 69) / 12) / rate * N;
          let sal = 0, w = 1;
          for (let h = 1; h <= 5 && f * h < N / 2 - 2; h++) {
            const c = Math.round(f * h);
            sal += w * Math.max(diff[c - 1], diff[c], diff[c + 1]);
            w *= 0.72;
          }
          // Sub-octave errors look strong in harmonic sums; require a real
          // fundamental by weighting it again.
          const c = Math.round(f);
          sal += 0.8 * Math.max(diff[c - 1], diff[c], diff[c + 1]);
          if (sal > best) { second = best; best = sal; midi = m; } else if (sal > second) second = sal;
        }
        on.pitch = midi;

        const f0 = Math.min(feat.frames - 1, Math.round(on.t * feat.fps) + 6);
        let ref = 0;
        for (let i = f0; i < Math.min(feat.frames, f0 + 8); i++) ref = Math.max(ref, feat.rms[i]);
        let i = f0;
        const limit = Math.min(feat.frames, f0 + Math.round(4 * feat.fps));
        while (i < limit && feat.rms[i] > ref * 0.3) i++;
        on.sustain = (i - f0) / feat.fps;
        if (progress && o % 128 === 0) progress(o / onsets.length);
      }
    }

    /**
     * Follow the leading voice through the whole song.
     *
     * Each frame scores every semitone by how well a harmonic series fits the
     * tonal peaks of the spectrum. A Viterbi search then finds the single
     * most convincing line: a leading voice is strong and mostly moves in
     * small steps, while accompaniment patterns hop around underneath it.
     */
    function trackMelody(x, rate, silence, fps, progress) {
      const N = 4096, WIN = 2600, HOPM = 512;
      const LOW = 50, HIGH = 91, P = HIGH - LOW + 1;
      const frames = Math.max(2, Math.floor(x.length / HOPM));
      const mfps = rate / HOPM;
      const fft = makeFFT(N), win = hann(WIN);
      const re = new Float64Array(N), im = new Float64Array(N);
      const mags = [new Float64Array(N / 2), new Float64Array(N / 2)];
      const top = Math.floor(5200 / rate * N);
      const sum = new Float64Array(N / 2 + 1), peaks = new Float32Array(N / 2);
      const sal = new Float32Array(frames * P);
      const loud = new Float32Array(frames);

      const plan = [];
      for (let p = 0; p < P; p++) {
        const f = 440 * Math.pow(2, (p + LOW - 69) / 12) / rate * N;
        const parts = [];
        for (let h = 1; h <= 8 && f * h < top; h++) {
          const r = Math.max(1, Math.round(f * h * 0.02));
          parts.push([Math.round(f * h) - r, Math.round(f * h) + r, Math.pow(PW.decay, h - 1)]);
        }
        // Tunes live mostly between G3 and C6.
        const m = p + LOW;
        const prior = m < 60 ? 1 - (60 - m) * 0.035 : m > 84 ? 1 - (m - 84) * 0.04 : 1 + (m - 60) * PW.slope;
        plan.push({ parts, prior });
      }

      for (let t = 0; t < frames; t += 2) {
        re.fill(0); im.fill(0);
        const s0 = t * HOPM - WIN / 2, s1 = s0 + HOPM;
        for (let j = 0; j < WIN; j++) {
          const a = s0 + j, b = s1 + j;
          if (a >= 0 && a < x.length) re[j] = x[a] * win[j];
          if (b >= 0 && b < x.length) im[j] = x[b] * win[j];
        }
        magnitudes2(fft, N, re, im, mags[0], mags[1]);
        for (let q = 0; q < 2 && t + q < frames; q++) {
          const mag = mags[q], row = (t + q) * P;
          for (let k = 0; k < top + 40; k++) sum[k + 1] = sum[k] + mag[k];
          // Keep what stands clear of its surroundings: tones, not drums.
          peaks.fill(0);
          let total = 0;
          for (let k = 8; k < top; k++) {
            if (mag[k] < mag[k - 1] || mag[k] < mag[k + 1]) continue;
            const a = Math.max(0, k - 30), b = k + 31;
            const floor = (sum[b] - sum[a]) / (b - a);
            const v = mag[k] - 1.5 * floor;
            if (v > 0) { peaks[k] = Math.pow(v, PW.pow); total += v; }
          }
          loud[t + q] = total;
          for (let p = 0; p < P; p++) {
            let s = 0;
            for (const [a, b, w] of plan[p].parts) {
              let m = 0;
              for (let k = a; k <= b; k++) if (peaks[k] > m) m = peaks[k];
              s += w * m;
            }
            sal[row + p] = s * plan[p].prior;
          }
        }
        if (progress && t % 512 === 0) progress(t / frames);
      }

      // Held chords and looping patterns sit at the same pitches for seconds
      // on end; a tune does not. Take part of that background away.
      const span = Math.round(1.6 * mfps), column = new Float32Array(frames);
      for (let p = 0; p < P; p++) {
        for (let t = 0; t < frames; t++) column[t] = sal[t * P + p];
        const back = bd.movingMean(column, span, span);
        let fresh = 0;
        for (let t = 0; t < frames; t++) {
          // A pitch that has just appeared draws the ear for a moment.
          const was = t > 7 ? Math.min(column[t - 5], column[t - 6], column[t - 7]) : 0;
          fresh = Math.max(fresh * PW.fade, column[t] - was);
          sal[t * P + p] = Math.max(0, column[t] - PW.back * back[t] + PW.fresh * Math.min(fresh, column[t]));
        }
      }

      // Normalise against the surrounding few seconds, so quiet passages count.
      const best = new Float32Array(frames);
      for (let t = 0; t < frames; t++) {
        let m = 0;
        for (let p = 0; p < P; p++) m = Math.max(m, sal[t * P + p]);
        best[t] = m;
      }
      const around = bd.movingMean(best, Math.round(2 * mfps), Math.round(2 * mfps));
      const globalRef = bd.percentile(best, 0.8) || 1;

      const REST = P;
      const cost = new Float32Array((P + 1) * (P + 1));
      for (let a = 0; a <= P; a++) {
        for (let b = 0; b <= P; b++) {
          const d = Math.abs(a - b);
          cost[a * (P + 1) + b] = a === b ? 0 : a === REST || b === REST ? PW.rest : PW.jump * (0.5 + Math.min(1.1, 0.055 * d) + (d === 12 ? 0.25 : 0));
        }
      }
      let score = new Float32Array(P + 1), next = new Float32Array(P + 1);
      const from = new Uint8Array(frames * (P + 1));
      for (let t = 0; t < frames; t++) {
        const ref = 0.75 * around[t] + 0.25 * globalRef + 1e-9;
        const quiet = silence[Math.min(silence.length - 1, Math.round(t / mfps * fps))];
        let lead = -Infinity, leadAt = 0;
        for (let b = 0; b <= P; b++) {
          let m = -Infinity, at = 0;
          for (let a = 0; a <= P; a++) {
            const v = score[a] - cost[a * (P + 1) + b];
            if (v > m) { m = v; at = a; }
          }
          const gain = b === REST ? (quiet ? 1 : PW.hush) : quiet ? 0 : sal[t * P + b] / ref;
          next[b] = m + gain;
          from[t * (P + 1) + b] = at;
          if (next[b] > lead) { lead = next[b]; leadAt = b; }
        }
        for (let b = 0; b <= P; b++) next[b] -= lead;
        const swap = score; score = next; next = swap;
        if (t === frames - 1) from.last = leadAt;
      }
      const path = new Uint8Array(frames);
      for (let t = frames - 1, s = from.last; t >= 0; t--) { path[t] = s; s = from[t * (P + 1) + s]; }

      // Contour to notes. Blips and vibrato are folded into their neighbours.
      let notes = [];
      for (let t = 0; t < frames;) {
        let e = t;
        while (e < frames && path[e] === path[t]) e++;
        if (path[t] !== REST) notes.push({ a: t, b: e, p: path[t] });
        t = e;
      }
      const min = Math.round(0.075 * mfps);
      for (let pass = 0; pass < 3; pass++) {
        const out = [];
        for (let i = 0; i < notes.length; i++) {
          const n = notes[i], prev = out[out.length - 1], after = notes[i + 1];
          const len = n.b - n.a;
          if (prev && prev.b === n.a && len <= min * 2 && Math.abs(prev.p - n.p) === 1 && after && after.a === n.b && after.p === prev.p) {
            prev.b = after.b; i++; continue;
          }
          if (prev && prev.b >= n.a - 1 && prev.p === n.p) { prev.b = n.b; continue; }
          if (len < min) { if (prev && prev.b === n.a) prev.b = n.b; continue; }
          out.push({ a: n.a, b: n.b, p: n.p });
        }
        notes = out;
      }

      /**
       * Was this pitch struck again at time s? Measures only the partials of
       * that pitch, in short windows, and looks for a dip followed by a rise.
       */
      const M = 900, shape = hann(M);
      const strength = (c, midi) => {
        let e = 0;
        for (let h = 1; h <= 5; h++) {
          const f = 440 * Math.pow(2, (midi - 69) / 12) * h;
          if (f > rate * 0.45) break;
          const w = 2 * Math.PI * f / rate, k = 2 * Math.cos(w);
          let s1 = 0, s2 = 0;
          const from = Math.round(c * rate) - M / 2;
          for (let i = 0; i < M; i++) {
            const q = from + i;
            const v = (q >= 0 && q < x.length ? x[q] * shape[i] : 0) + k * s1 - s2;
            s2 = s1; s1 = v;
          }
          e += Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - k * s1 * s2));
        }
        return e;
      };
      const rise = (s, midi) => {
        let before = Infinity, after = 0;
        for (const d of [-0.045, -0.03, -0.015, 0]) before = Math.min(before, strength(s + d, midi));
        for (const d of [0.03, 0.045, 0.06]) after = Math.max(after, strength(s + d, midi));
        return after > 0 ? Math.max(0, 1 - before / after) : 0;
      };
      return { notes: notes.map((n) => ({ t: n.a / mfps, end: n.b / mfps, pitch: n.p + LOW })), rise };
    }

    /**
     * Join melody and onsets: which attacks start a melody note, which belong
     * to the accompaniment, and which melody notes began without an attack.
     */
    function weaveMelody(x, rate, onsets, melody) {
      const notes = melody.notes;
      const made = [];
      let k = 0;
      for (const o of onsets) { o.mel = 0; o.len = 0; }
      for (let i = 0; i < notes.length; i++) {
        const n = notes[i];
        while (k < onsets.length && onsets[k].t < n.t - 0.085) k++;
        let pick = null, score = 0;
        for (let j = k; j < onsets.length && onsets[j].t < n.t + 0.085; j++) {
          const s = (0.4 + onsets[j].strength) * (1 - Math.abs(onsets[j].t - n.t) / 0.13) * (onsets[j].mel ? 0.3 : 1);
          if (s > score) { score = s; pick = onsets[j]; }
        }
        if (pick) { pick.mel = 1; pick.pitch = n.pitch; pick.len = n.end - pick.t; n.t = pick.t; }
        else if (n.end - n.t >= 0.13) {
          // A slurred note: the pitch changed without a new attack.
          made.push({ t: n.t, strength: 0.45, low: 0, high: 0, bright: 0, pitch: n.pitch, sustain: n.end - n.t, mel: 0.8, len: n.end - n.t, soft: true });
        }
      }
      // Repeated melody notes: same pitch, struck again.
      let m = 0;
      for (const o of onsets) {
        while (m < notes.length && notes[m].end < o.t - 0.02) m++;
        const n = notes[m];
        if (o.mel || !n || o.t < n.t) continue;
        const swell = melody.rise(o.t, n.pitch);
        if (swell > 0.36) { o.mel = 0.9; o.pitch = n.pitch; o.len = n.end - o.t; }
        else if (o.strength < 0.35 && o.low < 0.4 && o.high < 0.4) o.mel = -0.5; // wobble inside a held note
      }
      // Many faint swells in one held note are vibrato or a shimmering choir.
      let j0 = 0;
      for (const n of notes) {
        while (j0 < onsets.length && onsets[j0].t < n.t + 0.03) j0++;
        const inside = [];
        for (let j = j0; j < onsets.length && onsets[j].t < n.end; j++) if (onsets[j].mel === 0.9) inside.push(onsets[j]);
        if (inside.length < 2) continue;
        const pace = (inside[inside.length - 1].t - n.t) / inside.length;
        const mean = inside.reduce((s, o) => s + o.strength, 0) / inside.length;
        if (pace < 0.24 && mean < 0.55) for (const o of inside) { o.mel = -0.5; o.len = 0; }
      }
      const all = onsets.concat(made).sort((a, b) => a.t - b.t);
      // A note lasts only until the next melody note begins.
      let later = Infinity;
      for (let i = all.length - 1; i >= 0; i--) {
        if (all[i].mel <= 0) continue;
        all[i].len = Math.max(0.05, Math.min(all[i].len, later - all[i].t));
        later = all[i].t;
      }
      return all;
    }

    /** Small spectrogram for the visualizer: 24 bands, about 20 a second. */
    function miniSpectrum(feat) {
      const OUT = 24, every = Math.max(1, Math.round(feat.fps / DS / 20));
      const rows = Math.floor(feat.bands.length / BANDS / every);
      const all = new Uint8Array(rows * OUT);
      let top = 1e-6;
      for (let i = 0; i < feat.bands.length; i += 7) top = Math.max(top, feat.bands[i]);
      for (let r = 0; r < rows; r++) {
        for (let b = 0; b < OUT; b++) {
          const a = Math.floor(b * BANDS / OUT), z = Math.max(a + 1, Math.floor((b + 1) * BANDS / OUT));
          let m = 0;
          for (let e = 0; e < every; e++) for (let k = a; k < z; k++) m = Math.max(m, feat.bands[(r * every + e) * BANDS + k]);
          all[r * OUT + b] = Math.round(255 * Math.min(1, m / top));
        }
      }
      return { bands: OUT, rate: feat.fps / DS / every, data: all };
    }

    /** Mark bars whose rhythm repeats an earlier bar. */
    function findPatterns(onsets, beats, bars) {
      const SLOTS = 16;
      const profiles = bars.map(([a, b]) => {
        const p = new Float32Array(SLOTS);
        for (const o of onsets) {
          if (o.t < a - 0.03 || o.t >= b - 0.03) continue;
          const s = Math.min(SLOTS - 1, Math.max(0, Math.round((o.t - a) / (b - a) * SLOTS)));
          p[s] = Math.max(p[s], o.strength);
        }
        return p;
      });
      return profiles.map((p, i) => {
        let best = -1, bestSim = 0.86;
        for (let j = Math.max(0, i - 32); j < i; j++) {
          let dot = 0, na = 0, nb = 0;
          for (let s = 0; s < SLOTS; s++) { dot += p[s] * profiles[j][s]; na += p[s] * p[s]; nb += profiles[j][s] * profiles[j][s]; }
          const sim = na && nb ? dot / Math.sqrt(na * nb) : 0;
          if (sim > bestSim) { bestSim = sim; best = j; }
        }
        return best;
      });
    }

    function analyze(x, rate, report) {
      const say = report || function () {};
      const duration = x.length / rate;

      say({ stage: 'spectrum', progress: 0 });
      const feat = features(x, rate, (p) => say({ stage: 'spectrum', progress: p }));
      const { fps } = feat;
      const silence = findSilence(feat.rms, fps);

      say({ stage: 'onsets', progress: 0 });
      const raw = bd.detectOnsets(feat.flux, silence.mask, fps);
      const onsets = [];
      for (const o of raw) {
        const rough = o.frame / fps;
        const fine = refineTime(x, rate, rough);
        const t = fine === null ? Math.max(0, rough - 0.008) : fine;
        const f = Math.round(o.frame);
        const prev = onsets[onsets.length - 1];
        if (prev && t - prev.t < 0.05) {
          if (o.strength > prev.strength) { prev.t = t; prev.strength = o.strength; }
          continue;
        }
        let lo = 0, hi = 0;
        for (let i = Math.max(0, f - 3); i < Math.min(feat.frames, f + 4); i++) {
          lo = Math.max(lo, feat.low[i]); hi = Math.max(hi, feat.high[i]);
        }
        onsets.push({ t, strength: o.strength, low: lo, high: hi, bright: feat.centroid[Math.min(feat.frames - 1, f + 4)] });
      }
      const lowRef = bd.percentile(onsets.map((o) => o.low), 0.9) || 1;
      const highRef = bd.percentile(onsets.map((o) => o.high), 0.9) || 1;
      for (const o of onsets) { o.low = Math.min(1.2, o.low / lowRef); o.high = Math.min(1.2, o.high / highRef); }
      describeOnsets(x, rate, onsets, feat, (p) => say({ stage: 'onsets', progress: p }));

      say({ stage: 'tempo', progress: 0 });
      // The pulse envelope is rebuilt from refined onsets, so beat times
      // inherit their accuracy; raw flux fills in softer passages.
      const env = new Float32Array(feat.frames);
      const mean = bd.movingMean(feat.flux, Math.round(0.4 * fps), Math.round(0.4 * fps));
      const top = bd.percentile(feat.flux, 0.97) || 1;
      const late = Math.round(0.008 * fps);
      for (let i = 0; i + late < feat.frames; i++) env[i] = 0.25 * Math.max(0, feat.flux[i + late] - mean[i + late]) / top;
      for (const o of onsets) {
        const c = o.t * fps;
        for (let i = Math.max(0, Math.floor(c - 4)); i <= Math.min(feat.frames - 1, c + 5); i++) {
          env[i] += (o.strength + 0.5 * o.low) * Math.exp(-0.5 * Math.pow((i - c) / 1.6, 2));
        }
      }
      const tempo = bd.estimateTempo(env, fps);
      const refined = bd.refineTempo(env, fps, tempo.bpm);
      say({ stage: 'beats', progress: 0.3 });
      const track = bd.trackBeats(env, fps, refined);
      const beats = track.beats.map((f) => f / fps);

      // Accent per beat: bass onset, overall onset, and harmonic change.
      const beatBands = beats.map((t, i) => {
        const a = Math.floor(t * fps / DS);
        const b = Math.max(a + 1, Math.floor((beats[i + 1] || t + 0.4) * fps / DS));
        const v = new Float32Array(BANDS);
        let c = 0;
        for (let f = a; f < b && (f + 1) * BANDS <= feat.bands.length; f++, c++) {
          for (let k = 0; k < BANDS; k++) v[k] += feat.bands[f * BANDS + k];
        }
        if (c) for (let k = 0; k < BANDS; k++) v[k] /= c;
        return v;
      });
      let oi = 0;
      const accent = beats.map((t, i) => {
        while (oi < onsets.length && onsets[oi].t < t - 0.05) oi++;
        const o = onsets[oi] && Math.abs(onsets[oi].t - t) <= 0.05 ? onsets[oi] : null;
        let change = 0;
        if (i > 0) for (let k = 0; k < 24; k++) change += Math.abs(beatBands[i][k] - beatBands[i - 1][k]);
        return (o ? o.strength + o.low : 0) + change / 24;
      });
      const metre = bd.findDownbeats(accent);
      const downbeats = [];
      for (let i = metre.phase; i < beats.length; i += metre.beatsPerBar) downbeats.push(i);

      say({ stage: 'melody', progress: 0 });
      const melody = trackMelody(x, rate, silence.mask, fps, (p) => say({ stage: 'melody', progress: p }));
      const events = weaveMelody(x, rate, onsets, melody);

      say({ stage: 'patterns', progress: 0.5 });
      const barEdges = downbeats.map((i) => beats[i]);
      const bars = [];
      if (barEdges.length && barEdges[0] > 0.2) bars.push([0, barEdges[0]]);
      for (let i = 0; i < barEdges.length; i++) bars.push([barEdges[i], barEdges[i + 1] || duration]);
      const repeats = findPatterns(events, beats, bars);

      // Compact curves for the generator, the preview and the stage lighting.
      const per = Math.max(1, Math.round(fps / 10));
      const count = Math.ceil(feat.frames / per);
      const curve = (src) => {
        const out = new Array(count);
        for (let i = 0; i < count; i++) {
          let s = 0, c = 0;
          for (let j = i * per; j < Math.min(feat.frames, (i + 1) * per); j++, c++) s += src[j];
          out[i] = s / Math.max(1, c);
        }
        return out;
      };
      const energyRaw = bd.gaussianSmooth(Float32Array.from(curve(feat.rms)), 8);
      const e5 = bd.percentile(energyRaw, 0.05), e95 = bd.percentile(energyRaw, 0.97);
      const energy = Array.from(energyRaw, (v) => +Math.max(0, Math.min(1, (v - e5) / Math.max(1e-6, e95 - e5, e95 * 0.35))).toFixed(3));

      const r4 = (v) => Math.round(v * 1e4) / 1e4;
      say({ stage: 'done', progress: 1 });
      return {
        version: 2,
        source: 'audio',
        duration: r4(duration),
        bpm: Math.round(600 / (track.period / fps)) / 10,
        steady: track.steady,
        confidence: r4(tempo.confidence),
        beatsPerBar: metre.beatsPerBar,
        beats: beats.map(r4),
        downbeats,
        onsets: events.map((o) => ({
          t: r4(o.t), strength: r4(o.strength), low: r4(o.low), high: r4(o.high),
          bright: Math.round(o.bright), pitch: o.pitch, sustain: r4(o.sustain),
          mel: o.mel, len: r4(o.len)
        })),
        melody: melody.notes.map((n) => [r4(n.t), r4(n.end - n.t), n.pitch]),
        spectrum: miniSpectrum(feat),
        bars: bars.map((b) => b.map(r4)),
        repeats,
        silence: silence.regions.map((s) => s.map(r4)),
        energy,
        energyRate: fps / per
      };
    }

    return { analyze };
  };

  /** Resample to mono at the analysis rate off the main thread. */
  async function toMono(buffer) {
    const length = Math.ceil(buffer.duration * ANALYSIS_RATE);
    const Offline = root.OfflineAudioContext || root.webkitOfflineAudioContext;
    const ctx = new Offline(1, length, ANALYSIS_RATE);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination); // channel down-mix is done by the graph
    src.start();
    const out = await ctx.startRendering();
    return out.getChannelData(0);
  }

  function workerSource() {
    return '"use strict";\n' +
      'const bd = (' + MP.createBeatDetector.toString() + ')();\n' +
      'const core = (' + MP.createAnalyzerCore.toString() + ')(bd);\n' +
      'onmessage = (e) => {\n' +
      '  try {\n' +
      '    const result = core.analyze(e.data.samples, e.data.rate, (p) => postMessage({ progress: p }));\n' +
      '    postMessage({ result });\n' +
      '  } catch (err) { postMessage({ error: String(err && err.message || err) }); }\n' +
      '};';
  }

  /**
   * Analyse an AudioBuffer.
   * @param {AudioBuffer} buffer
   * @param {(p:{stage:string, progress:number})=>void} onProgress
   * @param {AbortSignal} [signal]
   */
  MP.analyzeBuffer = async function analyzeBuffer(buffer, onProgress, signal) {
    return MP.analyzeSamples(await toMono(buffer), onProgress, signal);
  };

  /** Analyse mono samples that are already at 22.05 kHz. */
  MP.analyzeSamples = async function analyzeSamples(samples, onProgress, signal) {
    if (signal && signal.aborted) throw new DOMException('Cancelled', 'AbortError');

    let peak = 0;
    for (let i = 0; i < samples.length; i += 7) peak = Math.max(peak, Math.abs(samples[i]));
    if (peak < 0.001) throw new Error('This recording is silent, so there is nothing to build a level from.');

    const onMainThread = async () => {
      // Only reached where blob workers are blocked. The page pauses briefly.
      await new Promise((r) => setTimeout(r, 50));
      const core = MP.createAnalyzerCore(MP.createBeatDetector());
      return core.analyze(samples, ANALYSIS_RATE, onProgress);
    };

    // A blob worker (rather than a .js URL) also works from file://.
    let worker, url;
    try {
      url = URL.createObjectURL(new Blob([workerSource()], { type: 'text/javascript' }));
      worker = new Worker(url);
    } catch (err) {
      if (url) URL.revokeObjectURL(url);
      return onMainThread();
    }
    try {
      return await new Promise((resolve, reject) => {
        let started = false;
        worker.onmessage = (e) => {
          started = true;
          if (e.data.progress) onProgress(e.data.progress);
          else if (e.data.error) reject(new Error(e.data.error));
          else resolve(e.data.result);
        };
        worker.onerror = (e) => {
          e.preventDefault();
          if (started) reject(new Error(e.message || 'The analysis stopped unexpectedly.'));
          else onMainThread().then(resolve, reject);
        };
        if (signal) signal.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')));
        worker.postMessage({ samples, rate: ANALYSIS_RATE });
      });
    } finally {
      worker.terminate();
      URL.revokeObjectURL(url);
    }
  };

  /**
   * Build the same analysis shape from taps recorded along to a video whose
   * audio the browser is not allowed to read.
   */
  MP.analyzeTaps = function analyzeTaps(taps, duration) {
    const list = taps.slice().sort((a, b) => a.t - b.t).filter((t, i, all) => i === 0 || t.t - all[i - 1].t > 0.05);
    if (list.length < 8) throw new Error('Tap at least 8 notes along with the song so there is a rhythm to build from.');
    const bd = MP.createBeatDetector();
    const fps = 172;
    const env = new Float32Array(Math.ceil(duration * fps));
    for (const tap of list) {
      const c = tap.t * fps;
      for (let i = Math.max(0, Math.floor(c - 12)); i < Math.min(env.length, c + 13); i++) {
        env[i] += Math.exp(-0.5 * Math.pow((i - c) / 4, 2));
      }
    }
    const tempo = bd.estimateTempo(env, fps);
    const track = bd.trackBeats(env, fps, tempo.bpm);
    const beats = track.beats.map((f) => f / fps);
    const nearest = (t) => beats.reduce((m, b) => Math.min(m, Math.abs(b - t)), 1e9);
    const pitchOfLane = [48, 60, 72, 84];
    const onsets = list.map((tap, i) => ({
      t: tap.t,
      strength: nearest(tap.t) < 0.07 ? 1 : 0.7,
      low: 0, high: 0, bright: 1000,
      pitch: pitchOfLane[tap.lane],
      lane: tap.lane,
      mel: 1,
      sustain: Math.min(4, (list[i + 1] ? list[i + 1].t : duration) - tap.t) * 0.8
    }));
    const downbeats = beats.map((_, i) => i).filter((i) => i % 4 === 0);
    const bars = downbeats.map((b, i) => [beats[b], beats[downbeats[i + 1]] || duration]);
    if (bars.length && bars[0][0] > 0) bars.unshift([0, bars[0][0]]);
    const n = Math.ceil(duration * 10);
    const density = new Float32Array(n);
    for (const tap of list) density[Math.min(n - 1, Math.floor(tap.t * 10))] += 1;
    const smooth = bd.gaussianSmooth(density, 20);
    const top = Math.max.apply(null, Array.from(smooth)) || 1;
    return {
      version: 1, source: 'taps', duration,
      bpm: Math.round(600 / (track.period / fps)) / 10,
      steady: track.steady, confidence: tempo.confidence, beatsPerBar: 4,
      beats, downbeats, onsets, bars, repeats: bars.map(() => -1), silence: [],
      energy: Array.from(smooth, (v) => v / top), energyRate: 10
    };
  };
})(typeof self !== 'undefined' ? self : globalThis);
