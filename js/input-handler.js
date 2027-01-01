/**
 * input-handler.js
 * Keyboard, mouse, touch and pen for one stage. Each event is stamped with the
 * song time at which it happened, not when the next frame gets round to it.
 */
(function (root) {
  'use strict';

  const MP = (root.MP = root.MP || {});

  /** Key code to lane. Number keys always work unless used for something else. */
  MP.LANE_KEYS = {};

  /** @param {{code:string}[]} keys four lanes, then pause and restart */
  MP.bindKeys = function bindKeys(keys) {
    const map = {};
    for (let i = 0; i < 4; i++) { map['Digit' + (i + 1)] = i; map['Numpad' + (i + 1)] = i; }
    for (const k of keys) delete map[k.code];
    for (let i = 0; i < 4; i++) map[keys[i].code] = i;
    MP.LANE_KEYS = map;
  };

  MP.InputHandler = class InputHandler {
    /**
     * @param {HTMLElement} surface element split into four equal lanes
     * @param {{press:Function, release:Function, time:(perfMs:number)=>number}} target
     */
    constructor(surface, target) {
      this.surface = surface;
      this.target = target;
      this.pointers = new Map();
      this.keys = new Map();
      this.held = [0, 0, 0, 0];
      this.enabled = true;
      this.abort = new AbortController();
      const o = { signal: this.abort.signal };
      const hard = { signal: this.abort.signal, passive: false };
      surface.addEventListener('pointerdown', (e) => this.pointerDown(e), hard);
      root.addEventListener('pointerup', (e) => this.pointerUp(e), o);
      root.addEventListener('pointercancel', (e) => this.pointerUp(e), o);
      // Stop iOS Safari from scrolling or zooming mid-song.
      surface.addEventListener('touchstart', (e) => e.preventDefault(), hard);
      surface.addEventListener('contextmenu', (e) => e.preventDefault(), o);
      root.addEventListener('keydown', (e) => this.keyDown(e), o);
      root.addEventListener('keyup', (e) => this.keyUp(e), o);
      root.addEventListener('blur', () => this.releaseAll(), o);
    }

    stamp(e) {
      const now = performance.now();
      const ts = e.timeStamp;
      return this.target.time(ts > 0 && now - ts >= 0 && now - ts < 250 ? ts : now);
    }

    down(lane, e) { this.held[lane]++; this.target.press(lane, this.stamp(e)); }

    up(lane, e) {
      this.held[lane] = Math.max(0, this.held[lane] - 1);
      if (!this.held[lane]) this.target.release(lane, this.stamp(e));
    }

    pointerDown(e) {
      if (!this.enabled || (e.pointerType === 'mouse' && e.button !== 0)) return;
      e.preventDefault();
      const r = this.surface.getBoundingClientRect();
      const lane = Math.max(0, Math.min(3, Math.floor((e.clientX - r.left) / r.width * 4)));
      this.pointers.set(e.pointerId, lane);
      this.down(lane, e);
    }

    pointerUp(e) {
      const lane = this.pointers.get(e.pointerId);
      if (lane === undefined) return;
      this.pointers.delete(e.pointerId);
      this.up(lane, e);
    }

    keyDown(e) {
      const lane = MP.LANE_KEYS[e.code];
      if (lane === undefined || e.ctrlKey || e.metaKey || e.altKey) return;
      if (!this.enabled || e.repeat || this.keys.has(e.code)) return;
      e.preventDefault();
      this.keys.set(e.code, lane);
      this.down(lane, e);
    }

    keyUp(e) {
      const lane = this.keys.get(e.code);
      if (lane === undefined) return;
      this.keys.delete(e.code);
      this.up(lane, e);
    }

    releaseAll() {
      this.pointers.clear();
      this.keys.clear();
      for (let l = 0; l < 4; l++) if (this.held[l]) { this.held[l] = 0; this.target.release(l, this.target.time(performance.now())); }
    }

    dispose() { this.abort.abort(); }
  };
})(typeof self !== 'undefined' ? self : globalThis);
