/**
 * audio-engine.js
 * Decoding, playback and the song clock.
 *
 * AudioContext.currentTime is the only timing authority. It advances in small
 * steps, so between steps it is extrapolated with performance.now() and pulled
 * straight back to the audio clock; rendering speed never enters into it.
 */
(function (root) {
  'use strict';

  const MP = (root.MP = root.MP || {});
  const AC = root.AudioContext || root.webkitAudioContext;
  const Offline = root.OfflineAudioContext || root.webkitOfflineAudioContext;
  const MAX_SECONDS = 15 * 60;
  const MAX_BYTES = 200 * 1024 * 1024;

  let ctx = null;
  let master = null;

  /** Create or wake the shared context. Call from a user gesture. */
  async function wake() {
    if (!AC) throw new Error('This browser has no Web Audio support. Use a current version of Chrome, Edge, Firefox or Safari.');
    if (!ctx) {
      ctx = new AC({ latencyHint: 'interactive' });
      master = ctx.createGain();
      master.connect(ctx.destination);
    }
    if (ctx.state !== 'running') {
      // resume() can stay pending when there is no gesture or no device.
      await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 1500))]);
    }
    if (ctx.state !== 'running') throw new Error('The browser has not allowed sound yet. Click or tap the page and try again.');
    return ctx;
  }

  function setVolume(v) {
    if (master) master.gain.setTargetAtTime(v * v, ctx.currentTime, 0.015);
  }

  /** Decode at a fixed rate, so a level does not depend on the sound card. */
  async function decode(arrayBuffer) {
    if (!Offline) throw new Error('This browser has no Web Audio support.');
    const off = new Offline(2, 1, 44100);
    let buffer;
    try {
      buffer = await new Promise((resolve, reject) => {
        const p = off.decodeAudioData(arrayBuffer, resolve, reject);
        if (p && p.then) p.then(resolve, reject);
      });
    } catch (err) {
      throw new Error('This browser could not decode that file. MP3, WAV, M4A and OGG usually work; a protected or damaged file will not.');
    }
    if (!buffer || buffer.duration < 5) throw new Error('That recording is shorter than 5 seconds. Choose a longer one.');
    if (buffer.duration > MAX_SECONDS) throw new Error('That recording is longer than 15 minutes, which is more than a browser tab can hold reliably. Choose a shorter one.');
    return buffer;
  }

  /** Content fingerprint (cyrb53) to recognise the same file again. */
  function fingerprint(arrayBuffer) {
    const b = new Uint8Array(arrayBuffer);
    let h1 = 0xdeadbeef ^ b.length, h2 = 0x41c6ce57 ^ b.length;
    const step = Math.max(1, Math.floor(b.length / 2000000));
    for (let i = 0; i < b.length; i += step) {
      h1 = Math.imul(h1 ^ b[i], 2654435761);
      h2 = Math.imul(h2 ^ b[i], 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
  }

  /** Smooth reading of AudioContext.currentTime at any performance timestamp. */
  class AudioClock {
    constructor(context) {
      this.ctx = context;
      this.raw = -1;
      this.diff = null; // audio time minus performance time, in seconds
    }

    sync() {
      const raw = this.ctx.currentTime;
      if (raw === this.raw) return;
      const diff = raw - performance.now() / 1000;
      if (this.diff === null || Math.abs(diff - this.diff) > 0.04) this.diff = diff;
      else this.diff += (diff - this.diff) * 0.1;
      this.raw = raw;
    }

    /** Audio time now, or at the moment an input event happened. */
    at(perfMs) {
      this.sync();
      const t = (perfMs === undefined ? performance.now() : perfMs) / 1000 + this.diff;
      // A stalled context must stall the game with it.
      return Math.min(t, this.ctx.currentTime + 0.06);
    }
  }

  /**
   * Plays one AudioBuffer and reports song time as heard by the listener.
   * YouTubeTransport in youtube.js offers the same interface.
   */
  class BufferTransport {
    constructor(buffer) {
      this.buffer = buffer;
      this.duration = buffer.duration;
      this.clock = new AudioClock(ctx);
      this.gain = ctx.createGain();
      // Feeds the visualizer. Taken before the volume control on purpose.
      this.analyser = ctx.createAnalyser();
      this.analyser.fftSize = 2048;
      this.analyser.smoothingTimeConstant = 0.55;
      this.gain.connect(this.analyser);
      this.gain.connect(master);
      this.source = null;
      this.origin = 0;     // context time at which song time is zero
      this.held = 0;       // song time while not playing
      this.playing = false;
      this.latency = 0;
      this.onended = null;
    }

    /** Play from a song position after `lead` seconds of silence. */
    play(from, lead) {
      this.halt();
      const when = ctx.currentTime + Math.max(0.06, lead || 0);
      const src = ctx.createBufferSource();
      src.buffer = this.buffer;
      src.connect(this.gain);
      const g = this.gain.gain;
      g.cancelScheduledValues(0);
      g.setValueAtTime(from > 0.02 ? 0 : 1, ctx.currentTime);
      if (from > 0.02) { g.setValueAtTime(0, when); g.linearRampToValueAtTime(1, when + 0.25); }
      src.start(when, Math.max(0, from));
      src.onended = () => {
        if (this.source !== src) return;
        this.held = this.duration;
        this.playing = false;
        this.source = null;
        if (this.onended) this.onended();
      };
      this.source = src;
      this.origin = when - from;
      this.clock = new AudioClock(ctx);
      this.latency = ctx.outputLatency || ctx.baseLatency || 0;
      this.playing = true;
    }

    time(perfMs) {
      if (!this.playing) return this.held;
      // Follow the reported output latency slowly; some browsers jitter it.
      const target = ctx.outputLatency || ctx.baseLatency || 0;
      this.latency += Math.max(-0.0005, Math.min(0.0005, target - this.latency));
      return this.clock.at(perfMs) - this.origin - this.latency;
    }

    pause() {
      if (!this.playing) return;
      this.held = this.time();
      this.halt();
    }

    /** Resume slightly earlier so the player can find the rhythm again. */
    resume(rewind) {
      const from = this.held - (rewind || 0);
      if (from < 0) this.play(0, -from); else this.play(from, 0);
    }

    halt() {
      const src = this.source;
      this.source = null;
      this.playing = false;
      if (src) { src.onended = null; try { src.stop(); } catch (e) { /* not started */ } src.disconnect(); }
    }

    /** Dip the music for a moment after a mistake. */
    duck() {
      if (!this.playing) return;
      const g = this.gain.gain, t = ctx.currentTime;
      g.cancelScheduledValues(t);
      g.setValueAtTime(0.35, t);
      g.linearRampToValueAtTime(1, t + 0.28);
    }

    get stalled() { return this.playing && ctx.state !== 'running'; }

    dispose() { this.halt(); this.gain.disconnect(); }
  }

  /** Schedule clicks for calibration; returns their context times. */
  function clickTrack(count, spacing) {
    const start = ctx.currentTime + 0.8;
    const times = [];
    for (let i = 0; i < count; i++) {
      const t = start + i * spacing;
      const osc = ctx.createOscillator(), g = ctx.createGain();
      osc.frequency.value = i % 4 === 0 ? 1320 : 880;
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.5, t + 0.002);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.07);
      osc.connect(g); g.connect(master);
      osc.start(t); osc.stop(t + 0.08);
      times.push(t);
    }
    return { times, clock: new AudioClock(ctx), latency: () => ctx.outputLatency || ctx.baseLatency || 0 };
  }

  MP.audio = {
    wake, decode, fingerprint, setVolume, clickTrack, BufferTransport, AudioClock, MAX_BYTES,
    get context() { return ctx; },
    onInterrupt(fn) { if (ctx) ctx.onstatechange = () => { if (ctx.state !== 'running') fn(); }; }
  };
})(typeof self !== 'undefined' ? self : globalThis);
