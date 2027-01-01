/**
 * tab-listener.js
 * Hears a video while the official YouTube player plays it, with permission
 * given in the browser's own prompt. Two ways in:
 *
 *   tab   : the sound of this tab, directly (Chrome and Edge on a computer)
 *   input : a recording input, normally the microphone (any browser)
 *
 * The sound is held in memory only until the notes have been found. It is
 * never written to storage, offered as a file, or sent anywhere.
 */
(function (root) {
  'use strict';

  const MP = (root.MP = root.MP || {});
  const RATE = 22050;
  // Typical delay between a sound and its arrival here, in seconds (measured
  // in Chrome). The timing offset in the editor covers what is left.
  const DELAY = { tab: 0.038, input: 0.05 };

  // Mixes to mono and, for inputs at 44.1 or 48 kHz, halves the rate behind a
  // short low-pass filter so a long song fits in memory.
  const WORKLET = `
    registerProcessor('tab-tap', class extends AudioWorkletProcessor {
      constructor(o) {
        super();
        this.step = o.processorOptions.step;
        this.buf = new Float32Array(2048); this.n = 0; this.at = 0; this.phase = 0;
        this.taps = [];
        const T = this.step * 8;
        let sum = 0;
        for (let i = 0; i <= T; i++) {
          const u = i - T / 2, v = (u ? Math.sin(Math.PI * u * 0.92 / this.step) / (Math.PI * u * 0.92 / this.step) : 1) * (0.5 - 0.5 * Math.cos(2 * Math.PI * (i + 1) / (T + 2)));
          this.taps.push(v); sum += v;
        }
        this.taps = this.step === 1 ? [1] : this.taps.map((v) => v / sum);
        this.past = new Float32Array(this.taps.length); this.p = 0;
      }
      process(inputs) {
        const input = inputs[0], L = this.past.length;
        for (let i = 0; i < 128; i++) {
          let s = 0;
          for (const ch of input) s += ch[i];
          this.p = (this.p + 1) % L;
          this.past[this.p] = input.length ? s / input.length : 0;
          if (++this.phase < this.step) continue;
          this.phase = 0;
          let v = 0;
          for (let k = 0; k < L; k++) v += this.taps[k] * this.past[(this.p - k + L) % L];
          if (!this.n) this.at = currentFrame + i - (L - 1) / 2;
          this.buf[this.n++] = v;
          if (this.n === 2048) {
            this.port.postMessage({ at: this.at / this.step, data: this.buf }, [this.buf.buffer]);
            this.buf = new Float32Array(2048); this.n = 0;
          }
        }
        return true;
      }
    });`;

  /** Why listening is impossible here, in words the player can act on, or ''. */
  function obstacle() {
    if (/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent)) return 'Phones and tablets cannot listen to a tab. Open the game in Chrome or Edge on a computer.';
    const policy = document.permissionsPolicy || document.featurePolicy;
    if (root.top !== root.self && (!policy || !policy.allowsFeature('display-capture'))) return 'The game is running inside a preview window, which blocks listening. Open it in its own tab, at its own web address.';
    if (!root.isSecureContext) return 'This address starts with http://, and browsers only allow listening on https:// addresses. Open the game from an https:// address.';
    const chromium = !!root.chrome || /Chrom(e|ium)\//.test(navigator.userAgent);
    if (!chromium || !navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia || !root.AudioWorkletNode) return 'This browser cannot listen to a tab. Open this same address in Chrome or Edge on a computer.';
    return '';
  }

  /** The same, for listening through a microphone or other input. */
  function inputObstacle() {
    const policy = document.permissionsPolicy || document.featurePolicy;
    if (root.top !== root.self && (!policy || !policy.allowsFeature('microphone'))) return 'The game is running inside a preview window, which blocks the microphone. Open it in its own tab, at its own web address.';
    if (!root.isSecureContext) return 'This address starts with http://, and browsers only allow the microphone on https:// addresses. Open the game from an https:// address.';
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !root.AudioWorkletNode) return 'This browser is too old to use the microphone here.';
    return '';
  }

  function resample(samples, from) {
    if (Math.abs(from - RATE) < 1) return Promise.resolve(samples);
    const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(samples.length * RATE / from)), RATE);
    const buffer = off.createBuffer(1, samples.length, from);
    buffer.copyToChannel(samples, 0);
    const src = off.createBufferSource();
    src.buffer = buffer; src.connect(off.destination); src.start();
    return off.startRendering().then((b) => b.getChannelData(0));
  }

  class TabListener {
    /** Opens the microphone prompt. Call directly from a click. */
    static async openInput() {
      let stream;
      try {
        // Call processing would treat the music as noise and remove it.
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
      } catch (err) {
        throw new Error(err.name === 'NotAllowedError' ? 'The microphone was not allowed. Press the button again and choose Allow, or unblock it beside the address bar.'
          : err.name === 'NotFoundError' ? 'No microphone was found on this device.'
          : 'The microphone could not be opened (' + err.message + ').');
      }
      return TabListener.attach(stream, 'input');
    }

    /** Opens the browser's permission prompt. Call directly from a click. */
    static async open() {
      let stream;
      try {
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: true,
          audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false },
          preferCurrentTab: true, selfBrowserSurface: 'include', surfaceSwitching: 'exclude', systemAudio: 'include'
        });
      } catch (err) {
        throw new Error(err.name === 'NotAllowedError'
          ? 'The browser was not allowed to listen to this tab. Press the button again and choose Share or Allow.'
          : 'This browser could not listen to the tab (' + err.message + ').');
      }
      if (!stream.getAudioTracks().length) {
        stream.getTracks().forEach((t) => t.stop());
        throw new Error('The tab was shared without its sound. Press the button again and turn on “Also share tab audio” before you allow it.');
      }
      return TabListener.attach(stream, 'tab');
    }

    static async attach(stream, kind) {
      const self = new TabListener();
      self.stream = stream;
      self.kind = kind;
      self.delay = DELAY[kind];
      try {
        // Firefox needs the context to run at the input's own rate.
        self.ctx = kind === 'tab' ? new AudioContext({ sampleRate: RATE }) : new AudioContext();
        await self.ctx.resume();
        self.step = Math.max(1, Math.floor(self.ctx.sampleRate / RATE + 0.01));
        self.rate = self.ctx.sampleRate / self.step;
        const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
        try { await self.ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
        const source = self.ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
        self.node = new AudioWorkletNode(self.ctx, 'tab-tap', { processorOptions: { step: self.step } });
        self.node.port.onmessage = (e) => self.take(e.data);
        source.connect(self.node);
        self.node.connect(self.ctx.destination); // silent output; keeps it running
        self.source = source; // Firefox may drop an unreferenced source
      } catch (err) { self.close(); throw err; }
      stream.getTracks().forEach((t) => { t.onended = () => { if (self.onstop) self.onstop(); }; });
      return self;
    }

    constructor() { this.chunks = []; this.marks = []; this.level = 0; this.onstop = null; }

    take(chunk) {
      // Nothing is kept while no video is playing.
      if (!this.marks.length) return;
      let p = 0;
      for (let i = 0; i < chunk.data.length; i += 4) p = Math.max(p, Math.abs(chunk.data[i]));
      this.level = Math.max(this.level, p);
      this.chunks.push(chunk);
    }

    /** Note where the video is right now. Call often while it plays. */
    mark(videoTime) { this.marks.push([this.ctx.currentTime, videoTime]); }

    /**
     * Lay the sound out on the video's own timeline. Stretches where the
     * video stood still (an advert, buffering, a pause) are left out.
     */
    async assemble() {
      const rate = this.rate;
      const runs = [];
      let run = null;
      for (let i = 1; i < this.marks.length; i++) {
        const [c0, v0] = this.marks[i - 1], [c1, v1] = this.marks[i];
        const moving = Math.abs((v1 - v0) - (c1 - c0)) < 0.12 && v1 > v0;
        if (!moving) { run = null; continue; }
        if (!run || Math.abs((v1 - c1) - run.ref) > 0.15) { run = { from: c0, ref: v1 - c1, diffs: [] }; runs.push(run); }
        run.to = c1;
        run.diffs.push(v1 - c1);
      }
      let end = 0;
      for (const r of runs) {
        r.diffs.sort((a, b) => a - b);
        r.shift = r.diffs[r.diffs.length >> 1] - this.delay;
        end = Math.max(end, r.to + r.shift);
      }
      const out = new Float32Array(Math.max(0, Math.ceil(end * rate)));
      let k = 0;
      for (const r of runs) {
        const shift = Math.round(r.shift * rate), a = r.from * rate, b = r.to * rate;
        while (k > 0 && this.chunks[k - 1].at + 2048 > a) k--;
        for (; k < this.chunks.length && this.chunks[k].at < b; k++) {
          const { at, data } = this.chunks[k];
          for (let i = 0; i < data.length; i++) {
            const f = Math.round(at) + i;
            if (f < a || f >= b) continue;
            const q = f + shift;
            if (q >= 0 && q < out.length) out[q] = data[i];
          }
        }
      }
      this.chunks = [];
      return { samples: await resample(out, rate), seconds: end };
    }

    close() {
      this.onstop = null;
      if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
      if (this.node) { this.node.port.onmessage = null; this.node.disconnect(); }
      if (this.ctx) this.ctx.close().catch(() => {});
      this.chunks = []; this.marks = [];
    }
  }

  MP.tabListener = { obstacle, supported: () => !obstacle(), open: TabListener.open, inputObstacle, openInput: TabListener.openInput };
})(typeof self !== 'undefined' ? self : globalThis);
