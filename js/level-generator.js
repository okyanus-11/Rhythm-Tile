/**
 * level-generator.js
 * Converts an analysis into a playable level. Every tile comes from a
 * detected onset. There is no random number anywhere in this file: the same
 * analysis and settings always give the same level.
 */
(function (root) {
  'use strict';

  const MP = (root.MP = root.MP || {});

  // Grid position of an onset relative to the beat.
  const BEAT = 0, HALF = 1, QUARTER = 2, TRIPLET = 3, FREE = 4;

  /**
   * weights : preference per grid position (0 = never used)
   * fill    : accompaniment tiles allowed per melody tile while a tune plays
   * nps     : target notes per second at average intensity
   * cap     : most notes allowed inside any one-second window
   * gap     : shortest time between consecutive tiles
   * jack    : shortest time between two tiles in the same lane
   * chord   : minimum beats between double tiles (0 = none)
   */
  const PRESETS = {
    easy:   { fill: 0.15, weights: [1, 0.12, 0, 0, 0.1],       nps: 1.5, cap: 3,  gap: 0.38,  jack: 0.55, chord: 0, chordGap: 1,    approach: 1.9 },
    normal: { fill: 0.35, weights: [1, 0.62, 0.1, 0.15, 0.3],  nps: 2.6, cap: 5,  gap: 0.21,  jack: 0.40, chord: 0, chordGap: 1,    approach: 1.55 },
    hard:   { fill: 0.8, weights: [1, 0.85, 0.6, 0.6, 0.6],   nps: 4.2, cap: 7,  gap: 0.135, jack: 0.27, chord: 4, chordGap: 0.27, approach: 1.25 },
    expert: { fill: 2, weights: [1, 0.95, 0.9, 0.9, 0.9],   nps: 6.6, cap: 10, gap: 0.095, jack: 0.20, chord: 2, chordGap: 0.19, approach: 1.0 }
  };

  /** How strongly melody notes are preferred over accompaniment. */
  const FOCUS = { melody: 1, balanced: 0.4, rhythm: 0 };

  const DEFAULTS = { follow: 'melody', difficulty: 'normal', density: 1, speed: 1, offset: 0, pattern: 'melody', doubles: true, holds: true };

  function curveAt(curve, rate, t) {
    if (!curve || !curve.length) return 0.5;
    return curve[Math.max(0, Math.min(curve.length - 1, Math.round(t * rate)))];
  }

  /** Attach each onset to the beat grid. */
  function quantise(analysis) {
    const { beats, onsets } = analysis;
    const downs = new Set(analysis.downbeats);
    let b = 0;
    return onsets.map((o) => {
      while (b + 1 < beats.length && beats[b + 1] <= o.t) b++;
      const out = { t: o.t, onset: o, slot: FREE, down: false };
      if (beats.length < 2) return out;
      const before = beats[b] <= o.t;
      const start = before ? beats[b] : beats[b] - (beats[1] - beats[0]);
      const end = before ? (beats[b + 1] !== undefined ? beats[b + 1] : start + beats[b] - beats[b - 1]) : beats[b];
      const period = end - start;
      let err = Math.min(0.045, period * 0.085);
      for (const [pos, slot] of [[0, BEAT], [1, BEAT], [0.5, HALF], [0.25, QUARTER], [0.75, QUARTER], [1 / 3, TRIPLET], [2 / 3, TRIPLET]]) {
        const g = start + pos * period;
        const d = Math.abs(o.t - g);
        if (d < err) {
          err = d;
          out.slot = slot;
          out.down = slot === BEAT && downs.has(pos === 1 ? b + 1 : b);
          // Average the detected attack with the grid to even out jitter.
          out.t = d < 0.03 ? (o.t + g) / 2 : o.t;
        }
      }
      return out;
    });
  }

  function insertSorted(list, item) {
    let lo = 0, hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].t < item.t) lo = mid + 1; else hi = mid;
    }
    list.splice(lo, 0, item);
    return lo;
  }

  function fits(list, t, gap, cap) {
    let lo = 0, hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].t < t) lo = mid + 1; else hi = mid;
    }
    if (lo > 0 && t - list[lo - 1].t < gap) return false;
    if (lo < list.length && list[lo].t - t < gap) return false;
    // Every one-second window containing t must stay within the cap.
    const near = [];
    for (let i = lo - 1; i >= 0 && t - list[i].t < 1; i--) near.unshift(list[i].t);
    near.push(t);
    for (let i = lo; i < list.length && list[i].t - t < 1; i++) near.push(list[i].t);
    for (let i = 0; i + cap < near.length; i++) if (near[i + cap] - near[i] < 1) return false;
    return true;
  }

  /** Choose which onsets become tiles, bar by bar, strongest first. */
  function selectNotes(analysis, preset, opts) {
    const density = opts.density;
    const focus = analysis.melody || analysis.source === 'taps' ? FOCUS[opts.follow] : 0;
    const gap = preset.gap / Math.sqrt(Math.max(1, density));
    const cap = Math.max(2, Math.round(preset.cap * Math.max(0.6, density)));
    const notes = quantise(analysis);
    const picked = [];
    const bars = analysis.bars.length ? analysis.bars : [[0, analysis.duration]];
    let n = 0, carry = 0;

    for (const [start, end] of bars) {
      const group = [];
      while (n < notes.length && notes[n].t < end - 0.03) group.push(notes[n++]);
      if (!group.length) { carry = 0; continue; }
      const mid = (start + end) / 2;
      const intensity = 0.65 + 0.6 * curveAt(analysis.energy, analysis.energyRate, mid);
      const ramp = 0.85 + 0.3 * (mid / analysis.duration);
      const want = preset.nps * density * intensity * ramp * (end - start) + carry;
      const budget = Math.max(1, Math.floor(want));
      carry = Math.min(1, Math.max(0, want - budget));

      for (const g of group) {
        const mel = g.onset.mel || 0, lead = focus * mel;
        // Melody notes are worth playing even in weaker rhythmic places.
        const w = Math.pow(preset.weights[g.slot], 1 - 0.55 * Math.max(0, lead));
        g.score = preset.weights[g.slot] && w * (0.35 + g.onset.strength) * (g.down ? 1.3 : 1) * Math.max(0.05, 1 + 2.2 * lead - 0.45 * focus * (mel <= 0 ? 1 : 0));
      }
      group.sort((a, b) => b.score - a.score || a.t - b.t);
      // While a tune is playing, accompaniment only fills around it.
      const tune = group.filter((g) => g.onset.mel > 0).length;
      let filler = focus && tune >= 2 ? Math.ceil(tune * preset.fill / focus) : Infinity;
      let used = 0;
      for (const g of group) {
        if (used >= budget || g.score < 0.05) break;
        const extra = !(g.onset.mel > 0);
        if (extra && filler <= 0) continue;
        if (!fits(picked, g.t, gap, cap)) continue;
        if (extra) filler--;
        insertSorted(picked, g);
        used++;
      }
    }
    return { picked, gap, cap };
  }

  /**
   * Choose lanes so the hand moves the way the tune moves: up in pitch is a
   * step right, down is a step left, a repeated note stays put, and a leap
   * travels further than a step. With only four lanes a long run has to turn
   * back somewhere, so the whole song is solved at once (dynamic programming
   * over the last two lanes) and the turns fall where they hurt least.
   */
  function assignLanes(analysis, notes, preset, pattern) {
    const n = notes.length;
    const target = notes.map((note, i) => {
      if (note.onset.lane !== undefined) return note.onset.lane; // tapped by the player
      // Place this pitch within the range of its neighbours, so lanes follow
      // the local phrase and not the register of the instrument.
      const mine = note.onset.pitch, lead = note.onset.mel > 0;
      let below = 0, equal = 0, total = 0;
      for (let j = Math.max(0, i - 7); j <= Math.min(n - 1, i + 7); j++) {
        if ((notes[j].onset.mel > 0) !== lead && j !== i) continue;
        const q = notes[j].onset.pitch;
        total++;
        if (q < mine) below++; else if (q === mine) equal++;
      }
      return Math.max(0, Math.min(3, ((below + equal / 2) / total) * 4 - 0.5));
    });
    // The previous melody note matters even when accompaniment sits between.
    const tapped = analysis.source === 'taps';

    const step = (i, a, b, c) => { // lanes of notes i-2, i-1 and i
      const note = notes[i], prev = notes[i - 1], prev2 = notes[i - 2];
      let cost = (tapped ? 6 : 0.55) * Math.abs(c - target[i]);
      if (!prev) return cost;
      const dt = note.t - prev.t;
      if (c === b && dt < preset.jack) cost += 100;
      if (prev2 && c === a && note.t - prev2.t < preset.jack) cost += 100;
      if (tapped) return cost;
      const both = note.onset.mel > 0 && prev.onset.mel > 0;
      const weight = both ? 1 : 0.35;
      const d = note.onset.pitch - prev.onset.pitch, move = c - b;
      if (d === 0) cost += weight * 1.1 * Math.abs(move);
      else {
        if (Math.sign(move) !== Math.sign(d)) cost += weight * (move === 0 ? 2.1 : 2.6);
        else {
          const size = Math.abs(d), want = size <= 2 ? 1 : size <= 5 ? 1.3 : size <= 9 ? 2 : 2.6;
          cost += weight * 0.4 * Math.abs(Math.abs(move) - want);
        }
      }
      // Skip over one accompaniment tile to keep the tune's own line intact.
      if (prev2 && !both && note.onset.mel > 0 && prev2.onset.mel > 0) {
        const e = note.onset.pitch - prev2.onset.pitch;
        if (Math.sign(c - a) !== Math.sign(e)) cost += e === 0 ? 0.6 : 2;
      }
      if (prev2 && c === b && b === a) cost += note.onset.pitch === prev2.onset.pitch ? 0.8 : 3;
      const same = (c < 2) === (b < 2);
      if (dt < 0.16 && same) cost += 0.4;
      if (dt < 0.16 && same && prev2 && (a < 2) === (c < 2)) cost += 0.9;
      if (pattern === 'hands' && same) cost += 3;
      return cost;
    };

    const solve = (echo) => {
      const back = new Uint8Array(n * 16);
      let score = new Float64Array(16).fill(1e9), next = new Float64Array(16);
      const pull = (i, lane) => (echo && echo[i] === lane ? -0.6 : 0);
      if (n === 1) { notes[0].lane = Math.round(target[0]); return; }
      for (let a = 0; a < 4; a++) for (let b = 0; b < 4; b++) score[a * 4 + b] = step(0, 0, 0, a) + step(1, 0, a, b) + pull(0, a) + pull(1, b);
      for (let i = 2; i < n; i++) {
        next.fill(1e9);
        for (let b = 0; b < 4; b++) {
          for (let c = 0; c < 4; c++) {
            let best = Infinity, at = 0;
            for (let a = 0; a < 4; a++) {
              const v = score[a * 4 + b] + step(i, a, b, c);
              if (v < best - 1e-9) { best = v; at = a; }
            }
            next[b * 4 + c] = best + pull(i, c);
            back[i * 16 + b * 4 + c] = at;
          }
        }
        const low = Math.min(...next);
        for (let k = 0; k < 16; k++) next[k] -= low;
        const swap = score; score = next; next = swap;
      }
      let state = 0;
      for (let k = 1; k < 16; k++) if (score[k] < score[state] - 1e-9) state = k;
      let b = state >> 2, c = state & 3;
      for (let i = n - 1; i >= 1; i--) {
        notes[i].lane = c;
        const a = i >= 2 ? back[i * 16 + b * 4 + c] : 0;
        if (i === 1) { notes[0].lane = b; break; }
        c = b; b = a;
      }
    };

    solve(null);
    if (tapped) return;
    // Second pass: a bar that repeats an earlier one should feel the same.
    const bars = analysis.bars, byBar = bars.map(() => []);
    let k = 0;
    notes.forEach((note, i) => {
      while (k + 1 < bars.length && bars[k + 1][0] <= note.t + 0.03) k++;
      byBar[k].push(i);
    });
    const rootOf = (b) => { let r = b; while (analysis.repeats[r] >= 0) r = analysis.repeats[r]; return r; };
    const echo = new Array(n).fill(-1);
    byBar.forEach((list, b) => {
      const r = rootOf(b);
      if (r === b) return;
      const pos = (i, q) => (notes[i].t - bars[q][0]) / (bars[q][1] - bars[q][0]);
      for (const i of list) {
        const twin = byBar[r].find((j) => Math.abs(pos(j, r) - pos(i, b)) < 0.025 && notes[j].onset.pitch === notes[i].onset.pitch);
        if (twin !== undefined) echo[i] = notes[twin].lane;
      }
    });
    solve(echo);
  }

  function addHolds(analysis, notes) {
    const beat = 60 / analysis.bpm;
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      const next = notes[i + 1] ? notes[i + 1].t : analysis.duration;
      const space = next - n.t;
      n.hold = 0;
      if (space < Math.max(0.6, beat * 1.15) || n.onset.strength < 0.35) continue;
      // A melody note knows how long it is sung; otherwise use the loudness.
      const ring = n.onset.mel > 0 && n.onset.len ? n.onset.len : n.onset.sustain;
      if (ring < space * 0.6) continue;
      if (i && notes[i - 1].hold && space < beat * 1.9) continue;
      const len = Math.min(ring, space - 0.22, beat * 4);
      if (len >= 0.35) n.hold = len;
    }
  }

  /** Doubles land on accented beats with both bass and treble attack. */
  function addDoubles(analysis, notes, preset) {
    const extra = [];
    if (!preset.chord) return extra;
    const beat = 60 / analysis.bpm;
    let last = -1e9;
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      if (n.slot !== BEAT || n.hold || n.t - last < preset.chord * beat - 0.05) continue;
      if (!(n.down || n.onset.strength >= 0.8) || n.onset.strength < 0.45 || n.onset.low < 0.45) continue;
      const before = i ? n.t - notes[i - 1].t : 9, after = notes[i + 1] ? notes[i + 1].t - n.t : 9;
      if (Math.min(before, after) < preset.chordGap) continue;
      for (const lane of [3 - n.lane, n.lane < 2 ? 2 : 1, n.lane < 2 ? 3 : 0]) {
        let clear = true;
        for (let j = i - 1; j >= 0 && n.t - notes[j].t < 1; j--) {
          if (notes[j].lane === lane && n.t - notes[j].t - notes[j].hold < preset.jack) clear = false;
        }
        for (let j = i + 1; j < notes.length && notes[j].t - n.t < 1; j++) {
          if (notes[j].lane === lane && notes[j].t - n.t < preset.jack) clear = false;
        }
        if (clear) { extra.push({ t: n.t, lane, hold: 0, double: true }); n.double = true; last = n.t; break; }
      }
    }
    return extra;
  }

  function summarise(tiles, duration) {
    let peak = 0;
    for (let i = 0, j = 0; i < tiles.length; i++) {
      while (tiles[i].t - tiles[j].t >= 1) j++;
      peak = Math.max(peak, i - j + 1);
    }
    const span = tiles.length > 1 ? tiles[tiles.length - 1].t - tiles[0].t : duration;
    return {
      tiles: tiles.length,
      average: Math.round(tiles.length / Math.max(1, span) * 10) / 10,
      peak,
      holds: tiles.filter((t) => t.hold > 0).length,
      doubles: tiles.filter((t) => t.double).length / 2
    };
  }

  MP.PRESETS = PRESETS;
  MP.LEVEL_DEFAULTS = DEFAULTS;

  /**
   * @param {object} analysis result of MP.analyzeBuffer or MP.analyzeTaps
   * @param {object} options  see LEVEL_DEFAULTS
   * @returns {{tiles:object[], stats:object, settings:object, approach:number}}
   */
  MP.generateLevel = function generateLevel(analysis, options) {
    const settings = Object.assign({}, DEFAULTS, options);
    const preset = PRESETS[settings.difficulty];
    if (!preset) throw new Error('Unknown difficulty: ' + settings.difficulty);
    const { picked } = selectNotes(analysis, preset, settings);
    if (picked.length < 4) {
      throw new Error('Too few clear notes were found in this recording to build a level. Try a song with a stronger rhythm.');
    }
    assignLanes(analysis, picked, preset, settings.pattern);
    if (settings.holds) addHolds(analysis, picked); else picked.forEach((n) => { n.hold = 0; });
    const extra = settings.doubles ? addDoubles(analysis, picked, preset) : [];

    const tiles = picked
      .map((n) => ({ t: n.t, lane: n.lane, hold: n.hold, double: !!n.double }))
      .concat(extra)
      .sort((a, b) => a.t - b.t || a.lane - b.lane)
      .map((n) => ({
        t: Math.round(n.t * 1e4) / 1e4,
        lane: settings.pattern === 'mirror' ? 3 - n.lane : n.lane,
        hold: Math.round(n.hold * 1e3) / 1e3,
        double: n.double
      }));
    return { tiles, settings, stats: summarise(tiles, analysis.duration), approach: preset.approach };
  };

  /** Check the promises the generator makes. Returns a list of problems. */
  MP.validateLevel = function validateLevel(level) {
    const preset = PRESETS[level.settings.difficulty];
    const problems = [];
    const lastIn = [null, null, null, null];
    let prevT = -9, together = 0;
    for (const tile of level.tiles) {
      const prev = lastIn[tile.lane];
      if (prev && tile.t - prev.t - prev.hold < Math.min(preset.jack, 0.2) - 1e-3) problems.push('same lane too soon at ' + tile.t);
      if (tile.t - prevT > 1e-6) { together = 1; prevT = tile.t; } else if (++together > 2) problems.push('more than two at once at ' + tile.t);
      for (const other of lastIn) {
        if (other && other.hold && other.t < tile.t && other.t + other.hold > tile.t) problems.push('tile during a hold at ' + tile.t);
      }
      lastIn[tile.lane] = tile;
    }
    return problems;
  };
})(typeof self !== 'undefined' ? self : globalThis);
