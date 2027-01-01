/**
 * game-engine.js
 * Rules only: judging, score, combo, accuracy, health and end conditions.
 * It is given song time and input, and knows nothing about audio or drawing.
 */
(function (root) {
  'use strict';

  const MP = (root.MP = root.MP || {});

  const WINDOWS = { perfect: 0.05, great: 0.095, good: 0.145 };
  const POINTS = { perfect: 100, great: 70, good: 40 };
  const WEIGHT = { perfect: 1, great: 0.75, good: 0.4 };
  const HEAL = { perfect: 1.6, great: 1, good: 0.3 };
  const DRAIN = { easy: 7, normal: 9, hard: 10, expert: 11 };
  const PENDING = 0, HIT = 1, MISSED = 2, HOLDING = 3;
  const SPEEDUP = 0.25; // tiles fall 25 % faster by the end of the song

  MP.TILE = { PENDING, HIT, MISSED, HOLDING };
  MP.WINDOWS = WINDOWS;

  MP.GameEngine = class GameEngine {
    /**
     * @param {object} level     from MP.generateLevel
     * @param {number} duration  song length in seconds
     * @param {{noFail?:boolean, auto?:boolean}} options
     */
    constructor(level, duration, options) {
      const opts = options || {};
      this.level = level;
      this.duration = duration;
      this.noFail = !!opts.noFail;
      this.auto = !!opts.auto;
      this.approach = level.approach / (level.settings.speed || 1);
      this.drain = DRAIN[level.settings.difficulty] || 9;
      this.listeners = [];
      this.reset();
    }

    reset(from) {
      const t0 = from || -Infinity;
      this.tiles = this.level.tiles.map((t, i) => ({
        id: i, t: t.t, lane: t.lane, hold: t.hold, double: t.double,
        state: t.t < t0 ? HIT : PENDING, at: -Infinity, grade: null, held: 0
      }));
      this.lanes = [[], [], [], []];
      for (const t of this.tiles) this.lanes[t.lane].push(t);
      this.next = [0, 0, 0, 0];
      this.active = [null, null, null, null];
      this.now = -Infinity;
      this.score = 0;
      this.combo = 0;
      this.maxCombo = 0;
      this.health = 100;
      this.counts = { perfect: 0, great: 0, good: 0, miss: 0, false: 0 };
      this.errors = [];
      this.status = 'playing';
      this.firstTile = this.tiles.length ? this.tiles[0].t : 0;
    }

    on(fn) { this.listeners.push(fn); }
    emit(type, data) { for (const fn of this.listeners) fn(type, data); }

    get multiplier() { return this.combo >= 60 ? 4 : this.combo >= 30 ? 3 : this.combo >= 10 ? 2 : 1; }

    get accuracy() {
      const c = this.counts;
      const total = c.perfect + c.great + c.good + c.miss + c.false * 0.5;
      if (!total) return 1;
      return (c.perfect * WEIGHT.perfect + c.great * WEIGHT.great + c.good * WEIGHT.good) / total;
    }

    /**
     * Scroll position as a closed-form function of time. Fall speed rises
     * through the song, and because position is computed rather than
     * accumulated per frame it cannot drift from the audio.
     */
    scroll(t) { return t + SPEEDUP * t * Math.max(0, t) / (2 * this.duration); }

    /** 0 at the hit line, 1 at the top of the lane. */
    ahead(tileTime, now) { return (this.scroll(tileTime) - this.scroll(now)) / this.approach; }

    /** Advance to song time t. Safe at any frame rate. */
    update(t) {
      if (this.status !== 'playing') return;
      this.now = t;
      for (let lane = 0; lane < 4; lane++) {
        const list = this.lanes[lane];
        while (this.next[lane] < list.length) {
          const tile = list[this.next[lane]];
          if (tile.state !== PENDING) { this.next[lane]++; continue; }
          if (this.auto && t >= tile.t) { this.hit(tile, tile.t, 'perfect'); continue; }
          if (t > tile.t + WINDOWS.good) { this.miss(tile, t); if (this.status !== 'playing') return; continue; }
          break;
        }
        const held = this.active[lane];
        if (held && t >= held.t + held.hold) this.finishHold(lane, held.t + held.hold);
      }
    }

    press(lane, t) {
      if (this.status !== 'playing' || this.auto) return null;
      const list = this.lanes[lane];
      let i = this.next[lane];
      while (i < list.length && (list[i].state !== PENDING || t > list[i].t + WINDOWS.good)) i++;
      const tile = list[i];
      if (tile) {
        const err = t - tile.t, size = Math.abs(err);
        if (size <= WINDOWS.good) {
          const grade = size <= WINDOWS.perfect ? 'perfect' : size <= WINDOWS.great ? 'great' : 'good';
          this.errors.push(err);
          this.hit(tile, t, grade);
          return grade;
        }
      }
      // Warming up before the first tile is free.
      if (t < this.firstTile - 1) return null;
      this.counts.false++;
      this.combo = 0;
      this.hurt(this.drain * 0.55);
      this.emit('false', { lane, t, early: !!tile && tile.t - t < 0.5 });
      if (this.health <= 0) this.fail(t);
      return 'false';
    }

    release(lane, t) {
      const tile = this.active[lane];
      if (tile) this.finishHold(lane, Math.min(t, tile.t + tile.hold));
    }

    releaseAll(t) { for (let l = 0; l < 4; l++) this.release(l, t); }

    hit(tile, t, grade) {
      tile.at = t;
      tile.grade = grade;
      tile.state = tile.hold ? HOLDING : HIT;
      if (tile.hold) this.active[tile.lane] = tile;
      this.counts[grade]++;
      this.combo++;
      this.maxCombo = Math.max(this.maxCombo, this.combo);
      this.score += POINTS[grade] * this.multiplier;
      this.health = Math.min(100, this.health + HEAL[grade]);
      this.emit('hit', { tile, lane: tile.lane, grade, err: t - tile.t });
    }

    finishHold(lane, t) {
      const tile = this.active[lane];
      this.active[lane] = null;
      tile.held = Math.max(0, Math.min(1, (t - tile.t) / tile.hold));
      tile.state = HIT;
      tile.at = t;
      // Letting go early only forfeits bonus points.
      this.score += Math.round(100 * tile.held) * this.multiplier;
      this.emit('hold', { tile, lane, full: tile.held > 0.9 });
    }

    miss(tile, t) {
      tile.state = MISSED;
      tile.at = t;
      this.counts.miss++;
      this.combo = 0;
      this.hurt(this.drain);
      this.emit('miss', { tile, lane: tile.lane });
      if (this.health <= 0) this.fail(t);
    }

    hurt(amount) { this.health = Math.max(this.noFail ? 1 : 0, this.health - amount); }

    fail(t) { this.status = 'failed'; this.failedAt = t; this.emit('end', { failed: true }); }

    finish() {
      if (this.status !== 'playing') return;
      for (let l = 0; l < 4; l++) if (this.active[l]) this.finishHold(l, this.active[l].t + this.active[l].hold);
      this.status = 'complete';
      this.emit('end', { failed: false });
    }

    result() {
      const acc = this.accuracy, c = this.counts;
      const rank = this.status === 'failed' ? '–' : acc >= 0.95 ? 'S' : acc >= 0.88 ? 'A' : acc >= 0.76 ? 'B' : acc >= 0.6 ? 'C' : 'D';
      const sorted = this.errors.slice().sort((a, b) => a - b);
      return {
        status: this.status, score: this.score, accuracy: acc, maxCombo: this.maxCombo, rank,
        counts: Object.assign({}, c), total: this.tiles.length,
        fullCombo: this.status === 'complete' && c.miss === 0 && c.false === 0,
        timing: sorted.length >= 10 ? sorted[Math.floor(sorted.length / 2)] : null,
        progress: this.status === 'failed' ? Math.max(0, Math.min(1, this.failedAt / this.duration)) : 1,
        errors: this.errors.slice()
      };
    }
  };
})(typeof self !== 'undefined' ? self : globalThis);
