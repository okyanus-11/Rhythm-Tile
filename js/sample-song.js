/**
 * sample-song.js
 * A short original étude synthesised in code, for trying
 * the game without a file at hand. It only produces sound: the level is made
 * by running that sound through the same analysis as any uploaded song.
 */
(function (root) {
  'use strict';

  const MP = (root.MP = root.MP || {});

  const BPM = 104;
  const CHORDS = [ // bass, then arpeggio tones (MIDI)
    [45, 57, 60, 64, 69], [41, 57, 60, 65, 69], [48, 55, 60, 64, 67], [43, 55, 59, 62, 67],
    [45, 57, 60, 64, 69], [38, 57, 62, 65, 69], [40, 56, 59, 64, 68], [45, 57, 60, 64, 69]
  ];
  const MELODY = [ // [beat in the 8-bar phrase, MIDI note, beats held]
    [0, 76, 1.5], [1.5, 74, 0.5], [2, 72, 1], [3, 69, 1], [4, 72, 1.5], [5.5, 74, 0.5], [6, 76, 2],
    [8, 79, 1], [9, 76, 1], [10, 74, 0.5], [10.5, 72, 0.5], [11, 74, 1], [12, 71, 3],
    [16, 76, 0.5], [16.5, 77, 0.5], [17, 76, 1], [18, 72, 1], [19, 69, 1], [20, 77, 1], [21, 76, 0.5], [21.5, 74, 0.5], [22, 72, 2],
    [24, 71, 1], [25, 74, 0.5], [25.5, 76, 0.5], [26, 80, 1], [27, 76, 1], [28, 81, 3]
  ];
  const FORM = ['quiet', 'melody', 'full', 'bridge', 'full'];

  MP.sampleSong = { title: 'Étude for Falling Tiles', bpm: BPM };

  /** Exact note times, used by the tests as ground truth. */
  MP.sampleSong.score = function score() {
    const beat = 60 / BPM, notes = [];
    FORM.forEach((part, p) => {
      const base = 0.5 + p * 32 * beat;
      for (let bar = 0; bar < 8; bar++) {
        const c = CHORDS[bar], t0 = base + bar * 4 * beat;
        notes.push({ t: t0, midi: c[0], len: 3.6 * beat, vel: part === 'quiet' ? 0.5 : 0.75 });
        if (part === 'full') notes.push({ t: t0 + 2 * beat, midi: c[0] + 12, len: 1.8 * beat, vel: 0.6 });
        const steps = part === 'full' ? 16 : 8;
        const shape = part === 'bridge' ? [4, 3, 2, 1, 2, 3, 4, 3] : [1, 2, 3, 4, 3, 2, 3, 2];
        for (let s = 0; s < steps; s++) {
          const onBeat = s % (steps / 4) === 0;
          notes.push({ t: t0 + s * 4 * beat / steps, midi: c[shape[s % 8]], len: 0.9 * beat, vel: (onBeat ? 0.5 : 0.3) * (part === 'quiet' ? 0.8 : 1) });
        }
      }
      if (part !== 'quiet') {
        for (const [b, midi, len] of MELODY) notes.push({ t: base + b * beat, midi: midi + (part === 'bridge' ? -12 : 0), len: len * beat, vel: 0.85 });
      }
    });
    const end = 0.5 + FORM.length * 32 * beat;
    [45, 57, 64, 69, 76, 81].forEach((m) => notes.push({ t: end, midi: m, len: 4, vel: 0.7 }));
    return notes.sort((a, b) => a.t - b.t);
  };

  MP.sampleSong.render = async function render() {
    const rate = 44100, TABLE = 2048;
    const notes = MP.sampleSong.score();
    const length = Math.ceil((notes[notes.length - 1].t + 5) * rate);
    const left = new Float32Array(length), right = new Float32Array(length);

    // Two wavetables, bright and mellow. A struck string starts as the first
    // and fades into the second.
    const table = (partials) => {
      const w = new Float32Array(TABLE + 1);
      for (let i = 0; i <= TABLE; i++) {
        for (let h = 0; h < partials.length; h++) w[i] += partials[h] * Math.sin(2 * Math.PI * (h + 1) * i / TABLE);
      }
      return w;
    };
    const bright = table([1, 0.5, 0.28, 0.17, 0.1, 0.06, 0.04]), mellow = table([1, 0.32, 0.08, 0.02]);

    let pause = performance.now();
    for (const n of notes) {
      const from = Math.round(n.t * rate), hold = Math.max(0.4, n.len);
      const count = Math.min(length - from, Math.round((hold + 0.12) * rate));
      const step = 440 * Math.pow(2, (n.midi - 69) / 12) * TABLE / rate;
      const pan = (Math.max(-0.6, Math.min(0.6, (n.midi - 62) / 40)) + 1) * Math.PI / 4;
      const gl = Math.cos(pan) * 1.3, gr = Math.sin(pan) * 1.3, level = n.vel * 0.2;
      // Per-sample factors for the two decay stages and for the tone.
      const d1 = Math.pow(0.35, 1 / (0.35 * rate)), d2 = Math.pow(0.12 / 0.35, 1 / (Math.max(0.05, hold - 0.35) * rate)), dt = Math.exp(-1 / (0.18 * rate));
      let env = level, tone = 1, phase = 0;
      for (let i = 0; i < count; i++) {
        const t = i / rate, k = phase | 0;
        let v = (mellow[k] + (bright[k] - mellow[k]) * tone) * env;
        if (t < 0.004) v *= t / 0.004;
        else if (t > hold) v *= Math.max(0, 1 - (t - hold) / 0.12);
        left[from + i] += v * gl;
        right[from + i] += v * gr;
        env *= t < 0.35 ? d1 : d2;
        tone *= dt;
        phase += step;
        if (phase >= TABLE) phase -= TABLE;
      }
      if (performance.now() - pause > 30) { // keep the page responsive
        await new Promise((r) => setTimeout(r, 0));
        pause = performance.now();
      }
    }
    // Gentle saturation rounds off the loudest chords.
    for (let i = 0; i < length; i++) { left[i] = Math.tanh(left[i] * 1.4) * 0.8; right[i] = Math.tanh(right[i] * 1.4) * 0.8; }

    const Offline = root.OfflineAudioContext || root.webkitOfflineAudioContext;
    const buffer = new Offline(2, 1, rate).createBuffer(2, length, rate);
    buffer.copyToChannel(left, 0);
    buffer.copyToChannel(right, 1);
    return buffer;
  };
})(typeof self !== 'undefined' ? self : globalThis);
