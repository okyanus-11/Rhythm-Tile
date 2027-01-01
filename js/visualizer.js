/**
 * visualizer.js
 * Draws the music around and behind the lanes.
 *
 *   spectrum : loudness of 24 pitch regions, low notes nearest the lanes
 *   wave     : the sound wave itself
 *   melody   : the tune the analysis heard, falling in time with the tiles
 *
 * Uploaded songs are read live from the audio output. A YouTube player keeps
 * its sound to itself, so those levels replay the spectrum stored when the
 * level was made.
 */
(function (root) {
  'use strict';

  const MP = (root.MP = root.MP || {});
  const BANDS = 24;
  const COOL = [126, 176, 222], WARM = [240, 158, 98], MOON = [233, 238, 248];

  const mix = (a, b, k) => a.map((v, i) => Math.round(v + (b[i] - v) * k)).join(',');

  MP.VISUALS = ['off', 'spectrum', 'wave', 'melody'];

  MP.Visualizer = class Visualizer {
    /**
     * @param {object} analysis
     * @param {{analyser?:AnalyserNode}} transport
     * @param {{style:string, calm:boolean}} options
     */
    constructor(analysis, transport, options) {
      this.analysis = analysis;
      this.node = transport.analyser || null;
      this.style = options.style;
      this.calm = options.calm;
      this.levels = new Float32Array(BANDS);
      this.tint = 0;
      this.flash = 0;
      if (this.node) {
        this.freq = new Uint8Array(this.node.frequencyBinCount);
        this.wave = new Uint8Array(this.node.fftSize);
        const nyquist = this.node.context.sampleRate / 2, n = this.freq.length;
        this.edges = [];
        for (let b = 0; b <= BANDS; b++) {
          const bin = Math.round(45 * Math.pow(9000 / 45, b / BANDS) / nyquist * n);
          this.edges.push(Math.max(b ? this.edges[b - 1] + 1 : 1, bin));
        }
      }
      const tune = analysis.melody && analysis.melody.length
        ? analysis.melody
        : analysis.onsets.map((o) => [o.t, Math.min(0.3, o.sustain || 0.2), o.pitch]);
      this.notes = tune;
      const sorted = tune.map((n) => n[2]).sort((a, b) => a - b);
      this.low = (sorted[Math.floor(sorted.length * 0.02)] || 55) - 1;
      this.high = Math.max(this.low + 8, (sorted[Math.floor(sorted.length * 0.98)] || 80) + 1);
      this.longest = tune.reduce((m, n) => Math.max(m, n[1]), 0);
    }

    hit() { this.flash = 1; }

    /** Advance once per frame, before any drawing. */
    update(t, energy, playing) {
      const dt = this.calm ? 0.08 : 0.22;
      this.tint += (energy - this.tint) * 0.03;
      this.flash *= 0.9;
      const s = this.analysis.spectrum;
      if (this.node && playing) this.node.getByteFrequencyData(this.freq);
      for (let b = 0; b < BANDS; b++) {
        let v = 0;
        if (playing && this.node) {
          let m = 0;
          for (let k = this.edges[b]; k < this.edges[b + 1] && k < this.freq.length; k++) m = Math.max(m, this.freq[k]);
          v = Math.pow(m / 255, 2) * (0.75 + 0.55 * b / BANDS);
        } else if (playing && s && s.data) {
          const r = Math.round(t * s.rate);
          v = r >= 0 && (r + 1) * s.bands <= s.data.length ? Math.pow(s.data[r * s.bands + b] / 255, 1.8) : 0;
        } else if (playing) v = energy * (0.4 + 0.3 * Math.sin(b * 1.7 + t * 3)) ;
        v = Math.min(1, Math.max(0, v));
        this.levels[b] = v > this.levels[b] ? this.levels[b] + (v - this.levels[b]) * (this.calm ? 0.25 : 0.65) : this.levels[b] * (1 - dt * 0.55);
      }
    }

    /**
     * @param {CanvasRenderingContext2D} c
     * @param {{x:number,y:number,w:number,h:number}} r area to fill
     * @param {number} base   y of the hit line
     * @param {number} alpha
     * @param {'left'|'right'|'centre'} side which way low notes face
     */
    draw(c, r, base, alpha, side, engine, now) {
      if (this.style === 'off' || r.w < 24) return;
      c.save();
      c.beginPath(); c.rect(r.x, r.y, r.w, r.h); c.clip();
      const tint = mix(COOL, WARM, Math.max(0, Math.min(1, this.tint * 1.2 - 0.1)));
      if (this.style === 'spectrum') this.drawSpectrum(c, r, base, alpha, side, tint);
      else if (this.style === 'wave') this.drawWave(c, r, base, alpha, tint, now);
      else this.drawMelody(c, r, base, alpha, engine, now, tint);
      c.restore();
    }

    drawSpectrum(c, r, base, alpha, side, tint) {
      const gap = r.w < 200 ? 2 : 4;
      const n = side === 'centre' ? BANDS * 2 : Math.max(8, Math.min(BANDS, Math.floor(r.w / 14)));
      const bw = r.w / n, tall = (base - r.y) * 0.62 * (1 + this.flash * 0.05);
      const up = c.createLinearGradient(0, base - tall, 0, base);
      up.addColorStop(0, 'rgba(' + tint + ',0.15)');
      up.addColorStop(1, 'rgba(' + tint + ',0.95)');
      for (let i = 0; i < n; i++) {
        let k = side === 'centre' ? Math.abs(i - BANDS + 0.5) - 0.5 : side === 'left' ? n - 1 - i : i;
        k = side === 'centre' ? k : k / n * BANDS;
        const v = this.levels[Math.min(BANDS - 1, Math.floor(k))];
        const h = Math.max(2, v * tall), x = r.x + i * bw + gap / 2;
        c.globalAlpha = alpha;
        c.fillStyle = up;
        c.fillRect(x, base - h, bw - gap, h);
        c.globalAlpha = alpha * 0.22; // reflection in the lacquer
        c.fillRect(x, base + 4, bw - gap, h * 0.3);
      }
    }

    drawWave(c, r, base, alpha, tint, now) {
      const mid = r.y + (base - r.y) * 0.55, tall = (base - r.y) * 0.34;
      c.globalAlpha = alpha;
      c.lineWidth = 2.5;
      c.lineJoin = 'round';
      c.strokeStyle = 'rgb(' + tint + ')';
      c.beginPath();
      const steps = Math.max(2, Math.floor(r.w / 3));
      if (this.node) {
        this.node.getByteTimeDomainData(this.wave);
        // Start at a rising zero crossing, so the trace stands still.
        let start = 0;
        const half = this.wave.length >> 1;
        while (start < half - 1 && !(this.wave[start] < 128 && this.wave[start + 1] >= 128)) start++;
        for (let i = 0; i <= steps; i++) {
          const v = (this.wave[start + Math.floor(i / steps * (half - 1))] - 128) / 128;
          c.lineTo(r.x + i / steps * r.w, mid - v * tall * 1.5);
        }
      } else {
        // No wave to read from a video: trace loudness over four seconds.
        const e = this.analysis.energy, rate = this.analysis.energyRate;
        for (let i = 0; i <= steps; i++) {
          const q = (now + (i / steps - 0.5) * 4) * rate, k = Math.floor(q);
          const v = k >= 0 && k + 1 < e.length ? e[k] + (e[k + 1] - e[k]) * (q - k) : 0;
          c.lineTo(r.x + i / steps * r.w, mid + tall * 0.5 - v * tall);
        }
      }
      c.stroke();
    }

    drawMelody(c, r, base, alpha, engine, now, tint) {
      const x = (p) => r.x + r.w * (0.06 + 0.88 * Math.max(0, Math.min(1, (p - this.low) / (this.high - this.low))));
      const y = (t) => base - engine.ahead(t, now) * (base - r.y);
      const notes = this.notes, wide = Math.max(6, Math.min(22, r.w / (this.high - this.low) * 0.8));
      let lo = 0, hi = notes.length;
      const first = now - this.longest - 1;
      while (lo < hi) { const m = (lo + hi) >> 1; if (notes[m][0] < first) lo = m + 1; else hi = m; }
      let px = null, py = null;
      for (let i = lo; i < notes.length; i++) {
        const [t, len, pitch] = notes[i];
        const a = y(t);
        if (a < r.y - 60) break;
        const b = y(t + len), cx = x(pitch), sounding = now >= t && now < t + len;
        if (b <= r.y + r.h) {
          if (px !== null && a > r.y - 60 && Math.abs(py - a) < 90) {
            c.globalAlpha = alpha * 0.35;
            c.strokeStyle = 'rgb(' + tint + ')';
            c.lineWidth = 1.5;
            c.beginPath(); c.moveTo(px, py); c.lineTo(cx, a); c.stroke();
          }
          c.globalAlpha = alpha * (sounding ? 1 : now >= t + len ? 0.25 : 0.6);
          c.fillStyle = 'rgb(' + (sounding ? MOON.join(',') : tint) + ')';
          c.fillRect(cx - wide / 2, b + 2, wide, Math.max(4, a - b - 4));
          if (sounding) {
            const g = c.createRadialGradient(cx, base, 0, cx, base, wide * 4);
            g.addColorStop(0, 'rgba(' + MOON.join(',') + ',0.7)');
            g.addColorStop(1, 'rgba(' + MOON.join(',') + ',0)');
            c.fillStyle = g;
            c.fillRect(cx - wide * 4, base - wide * 4, wide * 8, wide * 8);
          }
        }
        px = cx; py = b;
      }
    }
  };
})(typeof self !== 'undefined' ? self : globalThis);
