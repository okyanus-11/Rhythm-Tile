/**
 * tab-listener.js
 * Listens to this browser tab while the official YouTube player plays, after
 * the player of the game allows it in the browser's own sharing prompt.
 *
 * The sound is held in memory only until the notes have been found. It is
 * never written to storage, offered as a file, or sent anywhere.
 */
(function (root) {
  'use strict';

  const MP = (root.MP = root.MP || {});
  const RATE = 22050;
  // Typical delay of Chrome's capture path, in seconds (measured).
  const CAPTURE_DELAY = 0.038;

  const WORKLET = `
    registerProcessor('tab-tap', class extends AudioWorkletProcessor {
      constructor() { super(); this.buf = new Float32Array(2048); this.n = 0; this.at = 0; }
      process(inputs) {
        const input = inputs[0];
        if (!this.n) this.at = currentFrame;
        for (let i = 0; i < 128; i++) {
          let s = 0;
          for (const ch of input) s += ch[i];
          this.buf[this.n + i] = input.length ? s / input.length : 0;
        }
        this.n += 128;
        if (this.n === 2048) {
          this.port.postMessage({ at: this.at, data: this.buf }, [this.buf.buffer]);
          this.buf = new Float32Array(2048); this.n = 0;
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

  class TabListener {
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
      const self = new TabListener();
      self.stream = stream;
      try {
        self.ctx = new AudioContext({ sampleRate: RATE });
        await self.ctx.resume();
        const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
        try { await self.ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
        const source = self.ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
        self.node = new AudioWorkletNode(self.ctx, 'tab-tap');
        self.node.port.onmessage = (e) => self.take(e.data);
        source.connect(self.node);
        self.node.connect(self.ctx.destination); // silent output; keeps it running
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
    assemble() {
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
        r.shift = r.diffs[r.diffs.length >> 1] - CAPTURE_DELAY;
        end = Math.max(end, r.to + r.shift);
      }
      const out = new Float32Array(Math.max(0, Math.ceil(end * RATE)));
      let k = 0;
      for (const r of runs) {
        const shift = Math.round(r.shift * RATE), a = r.from * RATE, b = r.to * RATE;
        while (k > 0 && this.chunks[k - 1].at + 2048 > a) k--;
        for (; k < this.chunks.length && this.chunks[k].at < b; k++) {
          const { at, data } = this.chunks[k];
          for (let i = 0; i < data.length; i++) {
            const f = at + i;
            if (f < a || f >= b) continue;
            const q = f + shift;
            if (q >= 0 && q < out.length) out[q] = data[i];
          }
        }
      }
      return { samples: out, rate: RATE, seconds: end };
    }

    close() {
      this.onstop = null;
      if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
      if (this.node) { this.node.port.onmessage = null; this.node.disconnect(); }
      if (this.ctx) this.ctx.close().catch(() => {});
      this.chunks = []; this.marks = [];
    }
  }

  MP.tabListener = { obstacle, supported: () => !obstacle(), open: TabListener.open };
})(typeof self !== 'undefined' ? self : globalThis);
