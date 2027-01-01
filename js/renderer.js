/**
 * renderer.js
 * Draws the stage on a canvas. Every position is derived from the song time
 * passed in, so a dropped frame costs smoothness but never sync.
 */
(function (root) {
  'use strict';

  const MP = (root.MP = root.MP || {});
  const INK = '#070a14', MOON = '#e9eef8', BRASS = '#e2b457', FELT = '#d2344a';
  const CALM = ['#0a1020', '#1d3557', '#5d8fb8'];
  const LOUD = ['#170d18', '#6a2a3c', '#e5965a'];

  function rounded(c, x, y, w, h, r) {
    const q = Math.max(0, Math.min(r, w / 2, h / 2));
    c.beginPath();
    c.moveTo(x + q, y);
    c.arcTo(x + w, y, x + w, y + h, q);
    c.arcTo(x + w, y + h, x, y + h, q);
    c.arcTo(x, y + h, x, y, q);
    c.arcTo(x, y, x + w, y, q);
    c.closePath();
  }

  MP.Renderer = class Renderer {
    constructor(canvas, options) {
      this.canvas = canvas;
      this.c = canvas.getContext('2d', { alpha: false });
      this.opts = Object.assign({ showKeys: true, keys: ['D', 'F', 'J', 'K'], calm: false, compact: false, backdrop: null }, options);
      this.sparks = [];
      this.glow = [0, 0, 0, 0];
      this.glowBad = [0, 0, 0, 0];
      this.word = null;
      this.mood = 0;
      this.last = 0;
      this.sprites = new Map();
      this.resize = this.resize.bind(this);
      this.observer = new ResizeObserver(this.resize);
      this.observer.observe(canvas);
      this.resize();
    }

    dispose() { this.observer.disconnect(); this.sprites.clear(); }

    resize() {
      const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
      if (!w || !h) return;
      const dpr = Math.min(2, root.devicePixelRatio || 1);
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
      this.w = w; this.h = h; this.dpr = dpr;
      this.lane = w / 4;
      this.hitY = Math.round(h * (this.opts.compact ? 0.84 : 0.8));
      this.tileH = Math.max(56, Math.min(this.lane * 1.45, h * 0.21));
      this.sprites.clear();
      const c = this.c;
      const grad = (s) => {
        const g = c.createLinearGradient(0, 0, 0, h);
        g.addColorStop(0, s[0]);
        g.addColorStop(0.45, s[1]);
        g.addColorStop(this.hitY / h, s[2]);
        g.addColorStop(Math.min(1, this.hitY / h + 0.004), s[1]);
        g.addColorStop(1, s[0]);
        return g;
      };
      this.bgCalm = grad(CALM);
      this.bgLoud = grad(LOUD);
    }

    /** Pre-rendered lacquer tile; blur is far too slow to redo each frame. */
    sprite(w, h, kind) {
      const H = Math.max(10, Math.round(h / 3) * 3);
      const key = kind + w.toFixed(1) + ':' + H;
      let s = this.sprites.get(key);
      if (s) return s;
      if (this.sprites.size > 160) this.sprites.clear();
      const pad = 22, d = this.dpr;
      const cv = document.createElement('canvas');
      cv.width = Math.ceil((w + pad * 2) * d);
      cv.height = Math.ceil((H + pad * 2) * d);
      const c = cv.getContext('2d');
      c.scale(d, d);
      c.translate(pad, pad);
      const r = Math.min(9, w * 0.09);
      const edge = kind === 'double' ? BRASS : kind === 'miss' ? FELT : '#bcd8ff';
      c.shadowColor = edge;
      c.shadowBlur = (kind === 'miss' ? 8 : 18) * d;
      rounded(c, 0, 0, w, H, r);
      c.fillStyle = INK;
      c.fill();
      c.shadowBlur = 0;
      const body = c.createLinearGradient(0, 0, 0, H);
      if (kind === 'miss') { body.addColorStop(0, '#4a1420'); body.addColorStop(1, '#260a12'); }
      else { body.addColorStop(0, '#262d42'); body.addColorStop(0.18, '#10141f'); body.addColorStop(0.8, '#05070c'); body.addColorStop(1, '#161c2b'); }
      c.fillStyle = body;
      c.fill();
      // Reflection of a lid edge across the lacquer
      c.save();
      c.clip();
      const shine = c.createLinearGradient(0, 0, w, H * 0.7);
      shine.addColorStop(0, 'rgba(255,255,255,0.20)');
      shine.addColorStop(0.42, 'rgba(255,255,255,0.05)');
      shine.addColorStop(0.43, 'rgba(255,255,255,0)');
      c.fillStyle = shine;
      c.fillRect(0, 0, w, H);
      c.restore();
      rounded(c, 0.75, 0.75, w - 1.5, H - 1.5, r);
      c.strokeStyle = edge;
      c.globalAlpha = 0.85;
      c.lineWidth = 1.5;
      c.stroke();
      s = { cv, pad, w: cv.width / d, h: cv.height / d };
      this.sprites.set(key, s);
      return s;
    }

    /** React to an engine event. */
    event(type, data) {
      if (type === 'hit') {
        this.glow[data.lane] = 1;
        this.word = { text: data.grade, at: performance.now(), color: data.grade === 'perfect' ? MOON : data.grade === 'great' ? '#a9cdf2' : '#8fa0bd' };
        if (!this.opts.calm) this.burst(data.lane, data.grade === 'perfect' ? 12 : 7, data.tile.double ? BRASS : MOON);
      } else if (type === 'hold' && data.full) {
        if (!this.opts.calm) this.burst(data.lane, 10, BRASS);
      } else if (type === 'miss') {
        this.glowBad[data.lane] = 1;
        this.word = { text: 'missed', at: performance.now(), color: FELT };
      } else if (type === 'false') {
        this.glowBad[data.lane] = 1;
        this.word = { text: data.early ? 'too early' : 'no tile', at: performance.now(), color: FELT };
      }
    }

    burst(lane, count, color) {
      const cx = (lane + 0.5) * this.lane;
      for (let i = 0; i < count; i++) {
        const a = -Math.PI * (0.12 + 0.76 * Math.random());
        const v = 120 + Math.random() * 260;
        this.sparks.push({ x: cx + (Math.random() - 0.5) * this.lane * 0.6, y: this.hitY, vx: Math.cos(a) * v, vy: Math.sin(a) * v, life: 1, color, r: 1 + Math.random() * 1.8 });
      }
      if (this.sparks.length > 220) this.sparks.splice(0, this.sparks.length - 220);
    }

    /**
     * @param {MP.GameEngine} engine
     * @param {number} now     song time in seconds (offset already applied)
     * @param {number} energy  0..1 loudness of the music here
     * @param {number[]} pressed fingers or keys down per lane
     */
    draw(engine, now, energy, pressed) {
      if (!this.w) { this.resize(); if (!this.w) return; }
      const c = this.c, { w, h, lane, hitY } = this;
      const stamp = performance.now();
      const dt = Math.min(0.05, (stamp - this.last) / 1000);
      this.last = stamp;
      this.mood += (energy - this.mood) * Math.min(1, dt * 1.5);

      c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      c.globalAlpha = 1;
      c.fillStyle = this.bgCalm;
      c.fillRect(0, 0, w, h);
      c.globalAlpha = Math.max(0, Math.min(1, this.mood * 1.15 - 0.1));
      c.fillStyle = this.bgLoud;
      c.fillRect(0, 0, w, h);

      if (this.opts.backdrop) this.opts.backdrop(c, w, h, hitY, now);
      c.globalAlpha = 1;

      for (let l = 0; l < 4; l++) {
        const held = pressed && pressed[l];
        const g = Math.max(this.glow[l], held ? 0.45 : 0), b = this.glowBad[l];
        if (g > 0.01 || b > 0.01) {
          const grad = c.createLinearGradient(0, hitY - h * 0.5, 0, hitY);
          grad.addColorStop(0, b > g ? 'rgba(210,52,74,0)' : 'rgba(233,238,248,0)');
          grad.addColorStop(1, b > g ? 'rgba(210,52,74,0.6)' : 'rgba(233,238,248,0.55)');
          c.globalAlpha = Math.max(g, b) * 0.8;
          c.fillStyle = grad;
          c.fillRect(l * lane, hitY - h * 0.5, lane, h * 0.5);
        }
        this.glow[l] = Math.max(0, g - dt * 4.5);
        this.glowBad[l] = Math.max(0, b - dt * 3);
      }

      c.globalAlpha = 0.16;
      c.fillStyle = MOON;
      for (let l = 1; l < 4; l++) c.fillRect(Math.round(l * lane) - 0.5, 0, 1, h);

      // Strip of felt at the front of the keybed: the hit line
      c.globalAlpha = 1;
      c.fillStyle = FELT;
      c.fillRect(0, hitY - 2, w, 4);
      c.globalAlpha = 0.28;
      c.fillRect(0, hitY - 7, w, 14);

      this.drawTiles(engine, now);

      if (this.opts.showKeys && !this.opts.compact) {
        c.textAlign = 'center';
        c.textBaseline = 'middle';
        c.font = '600 15px "Hanken Grotesk", system-ui, sans-serif';
        for (let l = 0; l < 4; l++) {
          c.globalAlpha = pressed && pressed[l] ? 1 : 0.5;
          c.fillStyle = MOON;
          c.fillText(this.opts.keys[l], (l + 0.5) * lane, Math.min(h - 18, hitY + (h - hitY) * 0.66), lane - 10);
        }
      }

      for (const s of this.sparks) {
        s.x += s.vx * dt; s.y += s.vy * dt; s.vy += 620 * dt; s.life -= dt * 1.9;
        if (s.life <= 0) continue;
        c.globalAlpha = s.life;
        c.fillStyle = s.color;
        c.fillRect(s.x - s.r, s.y - s.r, s.r * 2, s.r * 2);
      }
      this.sparks = this.sparks.filter((s) => s.life > 0);

      if (this.word && !this.opts.compact) {
        const age = (stamp - this.word.at) / 1000;
        if (age < 0.55) {
          const rise = this.opts.calm ? 0 : 10 * (1 - Math.pow(1 - Math.min(1, age * 5), 3));
          c.globalAlpha = age < 0.3 ? 1 : 1 - (age - 0.3) / 0.25;
          c.textAlign = 'center';
          c.textBaseline = 'alphabetic';
          c.font = 'italic 500 ' + Math.round(Math.min(40, w * 0.085)) + 'px "Bodoni Moda", Didot, "Bodoni MT", serif';
          c.shadowColor = 'rgba(5,7,14,0.9)';
          c.shadowBlur = 14;
          c.fillStyle = this.word.color;
          c.fillText(this.word.text, w / 2, h * 0.44 - rise);
          c.shadowBlur = 0;
        }
      }
      c.globalAlpha = 1;
    }

    drawTiles(engine, now) {
      const c = this.c, { lane, hitY, h, tileH } = this;
      const T = MP.TILE, inset = Math.max(3, lane * 0.045), tw = lane - inset * 2;
      for (let l = 0; l < 4; l++) {
        const list = engine.lanes[l], x = l * lane + inset;
        let i = Math.max(0, engine.next[l] - 3);
        for (; i < list.length; i++) {
          const tile = list[i];
          const y = hitY - engine.ahead(tile.t, now) * hitY;
          if (y < -tileH) break;
          // Shrink rather than overlap when the same lane repeats quickly.
          const follow = list[i + 1], before = list[i - 1];
          let th = tileH;
          if (follow) th = Math.min(th, Math.abs(engine.ahead(follow.t, now) - engine.ahead(tile.t, now)) * hitY - 5);
          if (before) th = Math.min(th, Math.abs(engine.ahead(tile.t, now) - engine.ahead(before.t + before.hold, now)) * hitY - 5);
          th = Math.max(18, th);
          const tail = tile.hold ? (engine.ahead(tile.t + tile.hold, now) - engine.ahead(tile.t, now)) * hitY : 0;

          if (tile.state === T.HIT) {
            if (tile.hold) continue;
            const age = now - tile.at;
            if (age < 0 || age > 0.22) continue;
            const k = age / 0.22;
            c.globalAlpha = (1 - k) * 0.85;
            c.fillStyle = tile.double ? BRASS : MOON;
            const grow = this.opts.calm ? 0 : k * 7;
            rounded(c, x - grow, y - th / 2 - grow, tw + grow * 2, th + grow * 2, 9);
            c.fill();
            c.globalAlpha = 1;
            continue;
          }
          if (y - tail - th / 2 > h + 30) continue;

          if (tile.hold) {
            const holding = tile.state === T.HOLDING;
            const headY = holding ? hitY : y;
            const top = Math.min(headY, y - tail);
            const body = c.createLinearGradient(0, top, 0, headY + 1);
            const col = tile.state === T.MISSED ? '210,52,74' : holding ? '233,238,248' : '188,216,255';
            body.addColorStop(0, 'rgba(' + col + ',' + (holding ? 0.35 : 0.14) + ')');
            body.addColorStop(1, 'rgba(' + col + ',' + (holding ? 0.9 : 0.5) + ')');
            c.fillStyle = body;
            rounded(c, x + tw * 0.28, top, tw * 0.44, Math.max(2, headY - top), tw * 0.16);
            c.fill();
            if (holding) continue;
          }
          const s = this.sprite(tw, th, tile.state === T.MISSED ? 'miss' : tile.double ? 'double' : 'tile');
          c.globalAlpha = tile.state === T.MISSED ? 0.8 : 1;
          c.drawImage(s.cv, x - s.pad, y - th / 2 - s.pad, s.w, s.h);
          c.globalAlpha = 1;
          if (tile.hold) {
            c.fillStyle = 'rgba(233,238,248,0.9)';
            c.beginPath(); c.arc(x + tw / 2, y, Math.max(3, tw * 0.05), 0, 7); c.fill();
          }
        }
      }
    }
  };

  /** Still and animated drawings of a whole song: waveform and tile map. */
  MP.drawOverview = function drawOverview(canvas, data) {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(2, root.devicePixelRatio || 1);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    }
    const c = canvas.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);
    const waveH = data.tiles ? h * 0.42 : h;
    const mid = waveH / 2;
    if (data.peaks) {
      const n = data.peaks.length, done = data.done === undefined ? 1 : data.done;
      const step = 3, bars = Math.floor(w / step);
      for (let i = 0; i < bars; i++) {
        const a = Math.floor(i / bars * n), b = Math.max(a + 1, Math.floor((i + 1) / bars * n));
        let p = 0;
        for (let j = a; j < b; j++) p = Math.max(p, data.peaks[j]);
        const bh = Math.max(1, p * (waveH - 6));
        c.fillStyle = i / bars <= done ? 'rgba(154,190,228,0.85)' : 'rgba(154,190,228,0.22)';
        c.fillRect(i * step, mid - bh / 2, 2, bh);
      }
    }
    if (data.onsets) {
      for (const o of data.onsets) {
        const x = o.t / data.duration * w, s = Math.min(1, o.strength);
        c.globalAlpha = 0.25 + 0.6 * s;
        c.fillStyle = BRASS;
        c.fillRect(x, mid - waveH * 0.5 * s, 1, waveH * s);
      }
      c.globalAlpha = 1;
    }
    if (data.silence) {
      c.fillStyle = 'rgba(210,52,74,0.18)';
      for (const [a, b] of data.silence) c.fillRect(a / data.duration * w, 0, Math.max(1, (b - a) / data.duration * w), h);
    }
    if (data.tiles) {
      const top = waveH + 6, rowH = (h - top) / 4;
      for (const t of data.tiles) {
        c.fillStyle = t.double ? BRASS : MOON;
        c.fillRect(t.t / data.duration * w, top + t.lane * rowH + 1, Math.max(1.5, t.hold / data.duration * w), Math.max(2, rowH - 2));
      }
    }
    if (data.melody && data.melody.length) {
      // The tune, drawn over the waveform: higher is higher in pitch.
      let lo = 127, hi = 0;
      for (const n of data.melody) { lo = Math.min(lo, n[2]); hi = Math.max(hi, n[2]); }
      c.fillStyle = MOON;
      for (const [t, len, p] of data.melody) c.fillRect(t / data.duration * w, 3 + (1 - (p - lo) / Math.max(1, hi - lo)) * (waveH - 8), Math.max(1.5, len / data.duration * w), 2);
    }
    if (data.position !== undefined) {
      c.fillStyle = FELT;
      c.fillRect(Math.max(0, Math.min(w - 2, data.position / data.duration * w)), 0, 2, h);
    }
  };
})(typeof self !== 'undefined' ? self : globalThis);
