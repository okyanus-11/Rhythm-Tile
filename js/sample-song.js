/**
 * sample-song.js
 * A short original étude rendered to PCM with the Web Audio API, for trying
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
    const rate = 44100;
    const notes = MP.sampleSong.score();
    const Offline = root.OfflineAudioContext || root.webkitOfflineAudioContext;
    const ctx = new Offline(2, Math.ceil((notes[notes.length - 1].t + 5) * rate), rate);
    const out = ctx.createDynamicsCompressor();
    out.threshold.value = -14;
    out.connect(ctx.destination);
    const partials = new Float32Array([0, 1, 0.5, 0.28, 0.17, 0.1, 0.06, 0.04]);
    const wave = ctx.createPeriodicWave(new Float32Array(partials.length), partials);
    for (const n of notes) {
      const osc = ctx.createOscillator();
      const env = ctx.createGain();
      const tone = ctx.createBiquadFilter();
      const pan = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
      const f = 440 * Math.pow(2, (n.midi - 69) / 12);
      osc.setPeriodicWave(wave);
      osc.frequency.value = f;
      tone.type = 'lowpass';
      tone.frequency.setValueAtTime(Math.min(12000, f * 9), n.t);
      tone.frequency.exponentialRampToValueAtTime(Math.max(300, f * 2), n.t + 0.5);
      const level = n.vel * 0.2;
      env.gain.setValueAtTime(0, n.t);
      env.gain.linearRampToValueAtTime(level, n.t + 0.004);
      env.gain.exponentialRampToValueAtTime(level * 0.35, n.t + 0.35);
      env.gain.exponentialRampToValueAtTime(level * 0.12, n.t + Math.max(0.4, n.len));
      env.gain.linearRampToValueAtTime(0, n.t + Math.max(0.4, n.len) + 0.12);
      osc.connect(tone); tone.connect(env);
      if (pan) { pan.pan.value = Math.max(-0.6, Math.min(0.6, (n.midi - 62) / 40)); env.connect(pan); pan.connect(out); } else env.connect(out);
      osc.start(n.t);
      osc.stop(n.t + Math.max(0.4, n.len) + 0.15);
    }
    return ctx.startRendering();
  };
})(typeof self !== 'undefined' ? self : globalThis);
