/**
 * storage.js
 * Levels and song files in IndexedDB; settings in localStorage. Where
 * IndexedDB is blocked, levels fall back to localStorage without their audio
 * and the player is asked for the song file again on loading.
 */
(function (root) {
  'use strict';

  const MP = (root.MP = root.MP || {});
  const DB = 'magic-piano', SETTINGS = 'magic-piano.settings', FALLBACK = 'magic-piano.levels';
  const KEYS = [
    { code: 'KeyD', label: 'D' }, { code: 'KeyF', label: 'F' }, { code: 'KeyJ', label: 'J' }, { code: 'KeyK', label: 'K' },
    { code: 'Space', label: 'Space' }, { code: 'KeyR', label: 'R' }
  ];
  const DEFAULTS = { visual: 'spectrum', keys: null, volume: 0.85, offset: 0, noFail: false, calm: false, showKeys: true, difficulty: 'normal' };
  let opening = null;

  function open() {
    if (!opening) {
      opening = new Promise((resolve, reject) => {
        if (!root.indexedDB) { reject(new Error('IndexedDB unavailable')); return; }
        const req = indexedDB.open(DB, 1);
        req.onupgradeneeded = () => {
          req.result.createObjectStore('levels', { keyPath: 'id' });
          req.result.createObjectStore('audio', { keyPath: 'id' });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      opening.catch(() => {});
    }
    return opening;
  }

  async function tx(stores, mode, work) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction(stores, mode);
      let out;
      const req = work(t);
      if (req) req.onsuccess = () => { out = req.result; };
      t.oncomplete = () => resolve(out);
      t.onerror = t.onabort = () => reject(t.error || new Error('Storage failed'));
    });
  }

  const local = {
    read() { try { return JSON.parse(localStorage.getItem(FALLBACK)) || []; } catch (e) { return []; } },
    write(list) { localStorage.setItem(FALLBACK, JSON.stringify(list)); }
  };

  MP.storage = {
    /** Four lanes, then pause and restart. */
    defaultKeys: () => KEYS.map((k) => Object.assign({}, k)),

    settings() {
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem(SETTINGS)); } catch (e) { /* unreadable or blocked */ }
      const s = Object.assign({}, DEFAULTS, saved);
      const valid = Array.isArray(s.keys) && s.keys.length === KEYS.length && s.keys.every((k) => k && typeof k.code === 'string' && k.code) &&
        new Set(s.keys.map((k) => k.code)).size === KEYS.length;
      if (!valid) s.keys = this.defaultKeys();
      return s;
    },
    saveSettings(s) { try { localStorage.setItem(SETTINGS, JSON.stringify(s)); } catch (e) { /* private mode */ } },

    /** @returns {Promise<{audioKept:boolean}>} */
    async saveLevel(record, blob) {
      try { await open(); } catch (e) {
        // localStorage is small, and the spectrum is only for show.
        const slim = Object.assign({}, record, { analysis: Object.assign({}, record.analysis, { spectrum: null }) });
        local.write(local.read().filter((l) => l.id !== record.id).concat(slim));
        return { audioKept: false };
      }
      await tx(['levels'], 'readwrite', (t) => { t.objectStore('levels').put(record); });
      if (!blob) return { audioKept: false };
      try {
        await tx(['audio'], 'readwrite', (t) => { t.objectStore('audio').put({ id: record.songId, blob }); });
        return { audioKept: true };
      } catch (e) {
        return { audioKept: false }; // usually the disk quota
      }
    },

    async listLevels() {
      let list;
      try { list = await tx(['levels'], 'readonly', (t) => t.objectStore('levels').getAll()); } catch (e) { list = local.read(); }
      return list.sort((a, b) => b.savedAt - a.savedAt);
    },

    async audioFor(songId) {
      try {
        const row = await tx(['audio'], 'readonly', (t) => t.objectStore('audio').get(songId));
        return row ? row.blob : null;
      } catch (e) { return null; }
    },

    async updateBest(id, best) {
      const list = await this.listLevels();
      const rec = list.find((l) => l.id === id);
      if (!rec) return;
      rec.best = best;
      try { await tx(['levels'], 'readwrite', (t) => { t.objectStore('levels').put(rec); }); }
      catch (e) { local.write(local.read().map((l) => (l.id === id ? rec : l))); }
    },

    async deleteLevel(id) {
      const list = await this.listLevels();
      const rec = list.find((l) => l.id === id);
      try {
        await tx(['levels'], 'readwrite', (t) => { t.objectStore('levels').delete(id); });
        // Keep the song while another saved level still uses it.
        if (rec && !list.some((l) => l.id !== id && l.songId === rec.songId)) {
          await tx(['audio'], 'readwrite', (t) => { t.objectStore('audio').delete(rec.songId); });
        }
      } catch (e) { local.write(local.read().filter((l) => l.id !== id)); }
    }
  };
})(typeof self !== 'undefined' ? self : globalThis);
