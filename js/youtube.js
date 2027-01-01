/**
 * youtube.js
 * YouTube support through the official IFrame Player API only. The player
 * gives us playback and a clock, never the audio signal, so levels for videos
 * are built from a rhythm the player taps along.
 */
(function (root) {
  'use strict';

  const MP = (root.MP = root.MP || {});
  const ID = /^[A-Za-z0-9_-]{11}$/;

  /** @returns {string|null} the 11-character video id */
  function parseUrl(text) {
    let url;
    const raw = String(text || '').trim();
    try { url = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw); } catch (e) { return null; }
    const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
    let id = null;
    if (host === 'youtu.be') id = url.pathname.slice(1).split('/')[0];
    else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      if (url.pathname === '/watch') id = url.searchParams.get('v');
      else {
        const m = url.pathname.match(/^\/(?:embed|shorts|live|v)\/([^/]+)/);
        id = m && m[1];
      }
    }
    return id && ID.test(id) ? id : null;
  }

  let api = null;
  function loadApi() {
    if (root.YT && root.YT.Player) return Promise.resolve(root.YT);
    if (!api) {
      api = new Promise((resolve, reject) => {
        const fail = (msg) => { api = null; reject(new Error(msg)); };
        const timer = setTimeout(() => fail('YouTube did not respond. Check your connection or any content blocker.'), 12000);
        root.onYouTubeIframeAPIReady = () => { clearTimeout(timer); resolve(root.YT); };
        const s = document.createElement('script');
        s.src = 'https://www.youtube.com/iframe_api';
        s.onerror = () => { clearTimeout(timer); s.remove(); fail(root.top !== root.self ? 'This preview window blocks YouTube. Open the game at its own web address to use video links.' : 'The YouTube player could not be loaded. Check your connection or any content blocker.'); };
        document.head.appendChild(s);
      });
    }
    return api;
  }

  const ERRORS = {
    2: 'YouTube rejected that video ID.',
    5: 'YouTube could not play this video in an embedded player.',
    100: 'That video was removed or is private.',
    101: 'The owner of this video does not allow it to play on other sites.',
    150: 'The owner of this video does not allow it to play on other sites.',
    153: 'YouTube needs the game to be opened from a web address, not as a file.'
  };

  /** Same interface as BufferTransport, driven by the embedded player. */
  class YouTubeTransport {
    static async create(mount, videoId) {
      const YT = await loadApi();
      const t = new YouTubeTransport();
      const el = document.createElement('div');
      mount.replaceChildren(el);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('The video did not load in time.')), 15000);
        t.player = new YT.Player(el, {
          width: '100%', height: '100%', videoId,
          playerVars: { playsinline: 1, rel: 0, controls: 1, disablekb: 1, origin: location.origin },
          events: {
            onReady: () => { clearTimeout(timer); resolve(); },
            onError: (e) => {
              clearTimeout(timer);
              const err = new Error(ERRORS[e.data] || 'YouTube reported error ' + e.data + '.');
              reject(err);
              if (t.onerror) t.onerror(err);
            },
            onStateChange: (e) => t.stateChanged(e.data)
          }
        });
      });
      t.duration = t.player.getDuration() || 0;
      t.title = (t.player.getVideoData && t.player.getVideoData().title) || 'YouTube video';
      return t;
    }

    constructor() {
      this.held = 0; this.playing = false; this.state = -1;
      this.diff = null; this.lead = null;
      this.onended = null; this.onerror = null; this.onpaused = null;
    }

    stateChanged(state) {
      this.state = state;
      if (!this.duration) this.duration = this.player.getDuration() || 0;
      if (state === 0 && this.playing) {
        this.held = this.duration; this.playing = false;
        if (this.onended) this.onended();
      }
      // The viewer used the player's own pause button.
      if (state === 2 && this.playing && !this.lead && this.onpaused) this.onpaused();
    }

    play(from, lead) {
      this.playing = true;
      this.diff = null;
      this.player.seekTo(Math.max(0, from), true);
      if (lead > 0) {
        this.player.pauseVideo();
        this.lead = { until: performance.now() + lead * 1000, from: Math.max(0, from) };
      } else {
        this.lead = null;
        this.held = Math.max(0, from);
        this.player.playVideo();
      }
    }

    time(perfMs) {
      if (!this.playing) return this.held;
      const now = performance.now();
      if (this.lead) {
        const left = (this.lead.until - now) / 1000;
        if (left > 0) return this.lead.from - left;
        this.held = this.lead.from;
        this.lead = null;
        this.player.playVideo();
      }
      if (this.state !== 1) return this.held; // buffering: the game waits too
      const diff = this.player.getCurrentTime() - now / 1000;
      if (this.diff === null || Math.abs(diff - this.diff) > 0.2) this.diff = diff;
      else this.diff += (diff - this.diff) * 0.03;
      this.held = now / 1000 + this.diff;
      return (perfMs === undefined ? now : perfMs) / 1000 + this.diff;
    }

    pause() { if (this.playing) { this.held = this.time(); this.playing = false; this.lead = null; this.player.pauseVideo(); } }
    resume(rewind) { const f = this.held - (rewind || 0); if (f < 0) this.play(0, -f); else this.play(f, 0); }
    halt() { this.playing = false; this.lead = null; try { this.player.pauseVideo(); } catch (e) { /* gone */ } }
    duck() {}
    setVolume(v) { this.player.setVolume(Math.round(v * 100)); }
    get stalled() { return false; }
    dispose() { this.halt(); try { this.player.destroy(); } catch (e) { /* gone */ } }
  }

  MP.youtube = { parseUrl, YouTubeTransport, get blockedByFile() { return location.protocol === 'file:'; } };
})(typeof self !== 'undefined' ? self : globalThis);
