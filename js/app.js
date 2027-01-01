/**
 * app.js
 * Screens and flow. Connects import, analysis, editor, game and storage.
 */
(function () {
  'use strict';

  const MP = window.MP;
  const $ = (id) => document.getElementById(id);
  const settings = MP.storage.settings();
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) settings.calm = true;
  MP.bindKeys(settings.keys);
  const laneLabels = () => settings.keys.slice(0, 4).map((k) => k.label);

  /** The song being worked on, from import through to results. */
  let project = null;
  let screen = 'menu';
  let frame = null;        // per-frame function of the active screen
  let leaveScreen = null;  // clean-up for the active screen

  /* ---------- Shared helpers ---------- */

  const clock = (s) => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
  const cap = (s) => s[0].toUpperCase() + s.slice(1);
  const number = (n) => n.toLocaleString('en-US');

  let toastTimer = 0;
  function toast(text) {
    const el = $('toast');
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
  }

  function facts(list, el) {
    el.replaceChildren(...list.map(([name, value]) => {
      const div = document.createElement('div'), dt = document.createElement('dt'), dd = document.createElement('dd');
      dt.textContent = name; dd.textContent = value;
      div.append(dt, dd);
      return div;
    }));
  }

  function show(id) {
    if (leaveScreen) { const fn = leaveScreen; leaveScreen = null; fn(); }
    frame = null;
    document.querySelectorAll('.screen').forEach((s) => { s.hidden = s.id !== id; });
    document.querySelectorAll('.tile.struck').forEach((t) => t.classList.remove('struck'));
    screen = id;
    document.body.dataset.screen = id;
    window.scrollTo(0, 0);
    const title = $(id).querySelector('h1, h2');
    if (title && id !== 'game') title.focus({ preventScroll: true });
    placeVideo();
  }

  function loop() {
    requestAnimationFrame(loop);
    if (frame) frame();
    // Text above the video can reflow at any time, so keep it on its slot.
    if (!$('yt-dock').hidden) placeVideo();
  }

  /** The video iframe must never be re-parented, so it floats over a slot. */
  function placeVideo() {
    const dock = $('yt-dock');
    const slot = $(screen).querySelector('.yt-slot:not([hidden])');
    const active = !!(slot && project && project.videoId);
    dock.hidden = !active;
    if (!active) return;
    const r = slot.getBoundingClientRect();
    Object.assign(dock.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
  }
  window.addEventListener('resize', placeVideo);
  document.addEventListener('scroll', placeVideo, true);

  function dropProject() {
    if (project && project.transport) project.transport.dispose();
    project = null;
    $('yt-dock').replaceChildren();
  }

  function goMenu() {
    dropProject();
    show('menu');
    MP.storage.listLevels().then((l) => { $('saved-count').textContent = l.length ? l.length + (l.length === 1 ? ' level' : ' levels') : 'None yet'; });
  }

  function navigate(id) {
    if (id === 'menu') goMenu();
    else if (id === 'import') { dropProject(); openImport(); }
    else if (id === 'saved') openSaved();
  }

  /* ---------- 2. Import ---------- */

  function openImport(message) {
    $('file-error').textContent = message || '';
    $('yt-error').textContent = '';
    $('yt-file-note').hidden = !MP.youtube.blockedByFile;
    show('import');
  }

  let loading = false;
  async function importFile(file) {
    if (!file || loading) return;
    const error = $('file-error');
    error.textContent = '';
    if (file.size > MP.audio.MAX_BYTES) { error.textContent = 'That file is over 200 MB. Choose a smaller one.'; return; }
    if (/^(image|text|application\/pdf)/.test(file.type)) { error.textContent = '“' + file.name + '” is not an audio file.'; return; }
    loading = true;
    const label = document.querySelector('.drop-main');
    const before = label.textContent;
    label.textContent = 'Opening ' + file.name + '…';
    try {
      await MP.audio.wake();
      const bytes = await file.arrayBuffer();
      const songId = MP.audio.fingerprint(bytes);
      const buffer = await MP.audio.decode(bytes);
      if (screen !== 'import') return;
      startProject({ title: file.name.replace(/\.[^.]+$/, ''), songId, blob: file, buffer });
      openDifficulty();
    } catch (err) {
      error.textContent = err.message;
    } finally {
      loading = false;
      label.textContent = before;
    }
  }

  function startProject(p) {
    dropProject();
    project = Object.assign({ source: 'audio', options: Object.assign({}, MP.LEVEL_DEFAULTS, { difficulty: settings.difficulty }), analysis: null, level: null, savedId: null, best: null }, p);
    if (project.buffer) {
      project.transport = new MP.audio.BufferTransport(project.buffer);
      project.peaks = wavePeaks(project.buffer);
    }
    MP.audio.setVolume(settings.volume);
  }

  /** @param {AudioBuffer|Float32Array} sound  @param {number} [seconds] full length when sound covers only part */
  function wavePeaks(sound, seconds) {
    const data = sound.getChannelData ? sound.getChannelData(0) : sound, n = 900, out = new Float32Array(n);
    const size = (seconds ? seconds * 22050 : data.length) / n;
    let top = 0;
    for (let i = 0; i < n; i++) {
      let m = 0;
      for (let j = Math.floor(i * size); j < Math.min(data.length, (i + 1) * size); j += 16) m = Math.max(m, Math.abs(data[j]));
      out[i] = m; top = Math.max(top, m);
    }
    if (top) for (let i = 0; i < n; i++) out[i] /= top;
    return out;
  }

  async function playSample() {
    if (loading) return;
    loading = true;
    try {
      await MP.audio.wake();
      toast('Rendering the étude…');
      const buffer = await MP.sampleSong.render();
      startProject({ title: MP.sampleSong.title, songId: 'sample', sample: true, buffer });
      openDifficulty();
    } catch (err) { toast(err.message); show('menu'); } finally { loading = false; }
  }

  /* ---------- 2b. YouTube tap-along ---------- */

  async function openYouTube(text) {
    const error = $('yt-error');
    error.textContent = '';
    const id = MP.youtube.parseUrl(text);
    if (!id) { error.textContent = text.trim() ? 'That is not a YouTube video address. It should look like youtube.com/watch?v=… or youtu.be/…' : 'Paste a YouTube video address first.'; return; }
    if (MP.youtube.blockedByFile) { error.textContent = 'The link is valid, but YouTube will not play on a page opened as a file. Open the game from a web address to use it.'; return; }
    startProject({ title: 'YouTube video', songId: 'yt-' + id, source: 'youtube', videoId: id });
    const p = project;
    openListen();
    try {
      await attachVideo();
      if (!p.transport.duration) throw new Error('Live streams cannot be used. Choose a normal video.');
      if (p.transport.duration > 15 * 60) throw new Error('That video is longer than 15 minutes. Choose a shorter one.');
      $('listen-song').textContent = p.title;
      $('listen-start').disabled = false;
      $('listen-mic').disabled = !!MP.tabListener.inputObstacle();
      $('tap-record').disabled = false;
    } catch (err) {
      if (project !== p) return;
      dropProject();
      openImport();
      $('yt-error').textContent = err.message;
    }
  }

  async function attachVideo() {
    const p = project;
    await MP.audio.wake().catch(() => {});
    const transport = await MP.youtube.YouTubeTransport.create($('yt-dock'), p.videoId);
    if (project !== p) { transport.dispose(); throw new Error('Cancelled'); }
    p.transport = transport;
    if (p.title === 'YouTube video') p.title = transport.title;
    transport.setVolume(settings.volume);
    placeVideo();
  }

  /** Play the video once, listen to the tab, and build the level from it. */
  function openListen() {
    show('listen');
    const p = project, wave = $('listen-wave'), start = $('listen-start'), early = $('listen-early'), state = $('listen-state'), error = $('listen-error');
    const can = MP.tabListener.supported(), mic = $('listen-mic'), micNo = MP.tabListener.inputObstacle();
    let ear = null, timer = 0, closed = false, ending = false, heard = 0, peaks = null, quietAt = 0;
    const length = () => (p.transport ? p.transport.duration : 0);
    const reset = () => {
      clearInterval(timer);
      if (ear) { ear.close(); ear = null; }
      if (p.transport) { p.transport.onended = null; p.transport.halt(); }
      start.hidden = !can; mic.hidden = false; early.hidden = true; wave.hidden = true;
      $('listen-tap').hidden = false;
      state.textContent = '';
    };
    reset();
    error.textContent = '';
    $('listen-song').textContent = p.title;
    start.disabled = !p.transport;
    mic.disabled = !p.transport || !!micNo;
    mic.classList.toggle('primary', !can);
    const linuxFox = /Firefox/.test(navigator.userAgent) && /Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent);
    const micHelp = 'Play the sound through speakers, not headphones, keep the room quiet, and allow the microphone when asked.' +
      (linuxFox ? ' If the list of microphones includes one that starts with “Monitor of”, choose it: it hears the computer directly, with no room noise.' : '');
    const shared = ' The video plays once from start to finish and the level builds itself. The sound is only used to find the notes, and is not saved.';
    $('listen-help').textContent = can
      ? 'Press the button, then allow this tab to be shared with its sound on.' + shared
      : micNo ? micNo + ' You can also tap the notes yourself here, or go back and use an audio file.'
      : 'This browser cannot hear the video directly, so the game listens through the microphone. ' + micHelp + shared;

    const finish = async () => {
      if (!ear || ending) return;
      ending = true;
      clearInterval(timer);
      const level = ear.level;
      let sound;
      try { sound = await ear.assemble(); } catch (err) { ending = false; reset(); error.textContent = 'The recording could not be prepared (' + err.message + ').'; return; }
      ending = false;
      if (closed) return;
      const viaMic = ear.kind === 'input';
      reset();
      if (level < 0.003) { error.textContent = viaMic ? 'The microphone heard nothing. Turn the speakers up, unplug headphones, and check that the right input was chosen.' : 'No sound came through. Check that the video is not muted, and that “Also share tab audio” is on when you allow it.'; return; }
      if (sound.seconds < 15) { error.textContent = 'Too little of the video was heard to build a level. Let it play for longer.'; return; }
      p.sound = sound.samples;
      p.peaks = wavePeaks(sound.samples, length());
      p.taps = null; p.analysis = null;
      generate();
    };

    const begin = async (open) => {
      error.textContent = '';
      start.disabled = mic.disabled = true;
      try {
        const opened = await open();
        if (closed) { opened.close(); return; }
        ear = opened;
      } catch (err) { if (!closed) error.textContent = err.message; return; } finally { start.disabled = false; mic.disabled = !!micNo; }
      start.hidden = true; mic.hidden = true; $('listen-tap').hidden = true; wave.hidden = false;
      heard = 0; quietAt = 0; peaks = new Float32Array(300);
      state.textContent = 'Starting the video. An advert may play first.';
      const tr = p.transport;
      tr.setVolume(Math.max(0.5, settings.volume));
      tr.onended = finish;
      ear.onstop = () => { if (heard >= 20) finish(); else { reset(); error.textContent = 'Listening was stopped before enough of the song had played.'; } };
      tr.play(0, 0);
      let previous = -1;
      timer = setInterval(() => {
        if (!ear || tr.state !== 1) return;
        const v = tr.player.getCurrentTime();
        ear.mark(v);
        if (v > previous && v - previous < 2) {
          heard = Math.max(heard, v);
          const last = ear.chunks[ear.chunks.length - 1];
          if (last) {
            let m = 0;
            for (let i = 0; i < last.data.length; i += 8) m = Math.max(m, Math.abs(last.data[i]));
            const a = Math.min(299, Math.floor(previous / tr.duration * 300)), b = Math.min(299, Math.floor(v / tr.duration * 300));
            for (let i = Math.max(0, a); i <= b; i++) peaks[i] = Math.max(peaks[i], m);
          }
          state.textContent = 'Listening: ' + clock(v) + ' of ' + clock(tr.duration);
          early.hidden = heard < 30;
          if (ear.level < 0.003) {
            quietAt = quietAt || performance.now();
            if (performance.now() - quietAt > 12000) { finish(); return; }
          }
        }
        previous = v;
      }, 100);
    };
    start.onclick = () => begin(MP.tabListener.open);
    mic.onclick = () => begin(MP.tabListener.openInput);
    early.onclick = finish;
    $('listen-tap').onclick = () => { openTapAlong(); $('tap-record').disabled = !p.transport; };
    frame = () => { if (!wave.hidden && peaks) MP.drawOverview(wave, { peaks, duration: length(), position: heard }); };
    leaveScreen = () => { closed = true; reset(); if (p.transport) p.transport.setVolume(settings.volume); };
  }

  function openTapAlong() {
    show('tapalong');
    const taps = [];
    let recording = false;
    const pads = $('pads'), record = $('tap-record'), done = $('tap-done'), count = $('tap-count');
    $('tap-error').textContent = '';
    record.disabled = true; done.disabled = true;
    record.textContent = 'Record'; count.textContent = 'No taps yet';
    const input = new MP.InputHandler(pads, {
      time: (ms) => (project && project.transport ? project.transport.time(ms) : 0),
      press(lane, t) {
        pads.children[lane].classList.add('on');
        setTimeout(() => pads.children[lane].classList.remove('on'), 60);
        if (!recording || t < 0.05) return;
        taps.push({ t, lane });
        count.textContent = taps.length + (taps.length === 1 ? ' tap' : ' taps');
        done.disabled = taps.length < 8;
      },
      release() {}
    });
    const stop = () => { recording = false; project.transport.halt(); record.textContent = 'Start over'; };
    record.onclick = () => {
      if (recording) { stop(); return; }
      taps.length = 0; recording = true; done.disabled = true;
      count.textContent = 'Listening for taps';
      record.textContent = 'Stop';
      record.blur();
      project.transport.onended = stop;
      project.transport.play(0, 0);
    };
    done.onclick = () => {
      stop();
      project.taps = taps.slice();
      project.analysis = null; project.sound = null; project.peaks = null;
      project.taps.forEach((t) => { t.t = Math.round((t.t - settings.offset / 1000) * 1e4) / 1e4; });
      project.taps = project.taps.filter((t) => t.t > 0);
      openDifficulty();
    };
    frame = () => { if (project && project.transport && recording) project.transport.time(); };
    leaveScreen = () => { input.dispose(); if (project && project.transport) { project.transport.onended = null; project.transport.halt(); } };
  }

  /* ---------- 3. Difficulty ---------- */

  function openDifficulty() {
    $('diff-song').textContent = project.title;
    show('difficulty');
  }

  /* ---------- 4. Generation ---------- */

  const STAGES = {
    decode: 'Preparing the recording',
    spectrum: 'Measuring pitch and loudness across the song',
    onsets: 'Finding where each note begins',
    tempo: 'Working out the tempo',
    beats: 'Following the beat',
    melody: 'Following the melody',
    patterns: 'Spotting bars that repeat',
    done: 'Placing tiles'
  };

  async function generate() {
    const p = project;
    show('generate');
    $('gen-title').textContent = 'Listening';
    $('gen-song').textContent = p.title;
    $('gen-error').textContent = '';
    $('gen-stage').textContent = STAGES.decode;
    $('gen-cancel').textContent = 'Cancel';
    facts([['length', clock(p.transport.duration)]], $('gen-facts'));
    const wave = $('gen-wave');
    wave.hidden = !p.peaks;
    const abort = new AbortController();
    let done = 0;
    $('gen-cancel').onclick = () => { abort.abort(); openDifficulty(); };
    frame = () => MP.drawOverview(wave, { peaks: p.peaks, done, duration: p.transport.duration, onsets: p.analysis && p.analysis.onsets, silence: p.analysis && p.analysis.silence });
    leaveScreen = () => abort.abort();
    try {
      const progress = (s) => {
        done = s.stage === 'spectrum' ? s.progress : 1;
        $('gen-stage').textContent = STAGES[s.stage] || '';
      };
      if (p.source === 'youtube' && p.analysis) {
        done = 1; // already heard: a new difficulty does not need the video again
      } else if (p.sound) {
        p.analysis = await MP.analyzeSamples(p.sound, progress, abort.signal);
        p.analysis.source = 'listened';
        p.sound = null; // the notes are all we need
      } else if (p.source === 'youtube') {
        $('gen-stage').textContent = 'Finding the beat in your taps';
        p.analysis = MP.analyzeTaps(p.taps, p.transport.duration);
      } else {
        p.analysis = await MP.analyzeBuffer(p.buffer, progress, abort.signal);
      }
      if (project !== p || abort.signal.aborted) return;
      p.level = MP.generateLevel(p.analysis, p.options);
      $('gen-title').textContent = 'Ready';
      $('gen-stage').textContent = 'Each line marks a note it heard.';
      facts([['length', clock(p.transport.duration)], ['beats per minute', p.analysis.bpm], [p.analysis.source === 'taps' ? 'taps' : 'notes heard', number(p.analysis.onsets.length)], ['tiles', number(p.level.tiles.length)]], $('gen-facts'));
      await new Promise((r) => setTimeout(r, 1400));
      if (project === p && !abort.signal.aborted && screen === 'generate') openPreview();
    } catch (err) {
      if (err.name === 'AbortError') return;
      p.analysis = null;
      $('gen-title').textContent = 'No level this time';
      $('gen-stage').textContent = '';
      $('gen-error').textContent = err.message;
      $('gen-cancel').textContent = 'Back';
    }
  }

  /* ---------- 5. Preview and editor ---------- */

  function offsetSeconds() { return (settings.offset + project.options.offset) / 1000; }
  function energyAt(t) {
    const a = project.analysis;
    return a.energy[Math.max(0, Math.min(a.energy.length - 1, Math.round(t * a.energyRate)))] || 0;
  }

  function openPreview() {
    const p = project, o = p.options, a = p.analysis;
    $('pre-yt').hidden = p.source !== 'youtube';
    show('preview');
    $('pre-title').textContent = p.title;
    $('pre-again').hidden = p.source === 'youtube';
    $('pre-facts').textContent = clock(p.transport.duration) + ' long, ' + a.bpm + ' BPM' + (a.steady ? '' : ' with a free tempo') +
      (a.source === 'taps' ? '. Built from your taps, so harder settings cannot add notes you did not tap.' : a.confidence < 0.25 ? '. The beat is faint here, so tiles lean on single notes.' : '.');
    $('pre-save').textContent = p.savedId ? 'Save changes' : 'Save level';

    const visual = new MP.Visualizer(a, p.transport, { style: settings.visual, calm: settings.calm });
    const renderer = new MP.Renderer($('pre-stage'), {
      calm: settings.calm, compact: true,
      backdrop: (c, w, h, hitY, now) => visual.draw(c, { x: 0, y: 0, w, h }, hitY, 0.34, 'centre', engine, now)
    });
    const map = $('pre-map');
    let engine, position = Math.max(0, (p.level.tiles[0] || { t: 0 }).t - 1);
    const tr = p.transport;

    const build = (from) => {
      engine = new MP.GameEngine(p.level, tr.duration, { auto: true });
      engine.reset(from);
      engine.on((type, data) => renderer.event(type, data));
    };
    const stats = (previous) => {
      const s = p.level.stats;
      let text = number(s.tiles) + ' tiles, ' + s.average + ' a second, ' + s.peak + ' at the busiest';
      if (s.holds) text += ', ' + s.holds + ' long';
      if (s.doubles) text += ', ' + s.doubles + ' double';
      $('pre-stats').textContent = text + (previous !== undefined && previous !== s.tiles ? ' (was ' + number(previous) + ' tiles)' : '');
    };
    const labels = () => {
      $('out-density').textContent = Math.round(o.density * 100) + '%';
      $('out-speed').textContent = o.speed.toFixed(2) + '×';
      $('out-offset').textContent = (o.offset > 0 ? '+' : '') + o.offset + ' ms';
    };
    const sync = () => {
      document.querySelector('input[name="difficulty"][value="' + o.difficulty + '"]').checked = true;
      document.querySelector('input[name="follow"][value="' + o.follow + '"]').checked = true;
      document.querySelector('input[name="pattern"][value="' + o.pattern + '"]').checked = true;
      $('set-density').value = o.density; $('set-speed').value = o.speed; $('set-offset').value = o.offset;
      $('set-holds').checked = o.holds; $('set-doubles').checked = o.doubles;
      labels();
    };
    const regenerate = () => {
      const before = p.level.stats.tiles;
      try { p.level = MP.generateLevel(a, o); } catch (err) { toast(err.message); return; }
      build(tr.time() - offsetSeconds());
      stats(before);
      labels();
    };
    const setPlaying = (on) => {
      $('pre-toggle').textContent = on ? '❚❚' : '▶';
      $('pre-toggle').setAttribute('aria-label', on ? 'Stop preview' : 'Play preview');
    };
    const playFrom = (t) => {
      position = Math.max(0, Math.min(tr.duration - 0.5, t));
      engine.reset(position - offsetSeconds());
      tr.play(position, 0);
      setPlaying(true);
    };
    const stop = () => { if (tr.playing) { tr.pause(); position = Math.max(0, tr.held); } setPlaying(false); };

    sync(); stats(); build(position);
    tr.onended = () => { position = 0; setPlaying(false); };
    tr.onpaused = stop;

    $('set-difficulty').onchange = (e) => { o.difficulty = settings.difficulty = e.target.value; MP.storage.saveSettings(settings); regenerate(); };
    $('set-follow').hidden = !(a.melody && a.melody.length);
    $('set-follow').onchange = (e) => { o.follow = e.target.value; regenerate(); };
    $('set-pattern').onchange = (e) => { o.pattern = e.target.value; regenerate(); };
    $('set-density').oninput = (e) => { o.density = +e.target.value; regenerate(); };
    $('set-speed').oninput = (e) => { o.speed = +e.target.value; regenerate(); };
    $('set-offset').oninput = (e) => { o.offset = +e.target.value; regenerate(); };
    $('set-holds').onchange = (e) => { o.holds = e.target.checked; regenerate(); };
    $('set-doubles').onchange = (e) => { o.doubles = e.target.checked; regenerate(); };
    $('pre-toggle').onclick = () => { if (tr.playing) stop(); else playFrom(position); };
    $('pre-play').onclick = () => { stop(); openGame(); };
    $('pre-save').onclick = save;
    $('pre-again').onclick = () => { stop(); generate(); };
    const seek = (e) => { const r = map.getBoundingClientRect(); playFrom((e.clientX - r.left) / r.width * tr.duration); };
    map.onpointerdown = seek;
    map.onkeydown = (e) => {
      const step = { ArrowRight: 5, ArrowLeft: -5, PageUp: 20, PageDown: -20 }[e.key];
      if (!step) return;
      e.preventDefault();
      playFrom(Math.max(0, tr.time()) + step);
    };
    map.setAttribute('aria-valuemax', Math.round(tr.duration));

    let second = -1;
    frame = () => {
      const t = tr.playing ? tr.time() : position;
      const at = t - offsetSeconds();
      if (tr.playing) engine.update(at);
      visual.update(t, energyAt(t), tr.playing);
      renderer.draw(engine, at, energyAt(t), null);
      MP.drawOverview(map, { peaks: p.peaks, melody: a.melody, duration: tr.duration, tiles: p.level.tiles, silence: a.silence, position: Math.max(0, t) });
      if (Math.floor(t) !== second) { second = Math.floor(t); map.setAttribute('aria-valuenow', Math.max(0, second)); map.setAttribute('aria-valuetext', clock(Math.max(0, t))); }
    };
    leaveScreen = () => { tr.onended = tr.onpaused = null; tr.halt(); renderer.dispose(); };
    playFrom(position);
  }

  async function save() {
    const p = project;
    const again = !!p.savedId;
    p.savedId = p.savedId || p.songId + '-' + Date.now().toString(36);
    const record = {
      id: p.savedId, songId: p.songId, title: p.title, source: p.source, sample: !!p.sample, videoId: p.videoId || null,
      savedAt: Date.now(), duration: p.transport.duration, options: Object.assign({}, p.options),
      analysis: p.analysis, level: p.level, best: p.best,
      peaks: p.source === 'youtube' && p.peaks ? Array.from(p.peaks, (v) => Math.round(v * 100) / 100) : null
    };
    try {
      const { audioKept } = await MP.storage.saveLevel(record, p.blob || null);
      toast(again ? 'Changes saved' : audioKept || p.source === 'youtube' || p.sample ? 'Level saved' : 'Level saved without its song. You will be asked for the file when you open it.');
      ['pre-save', 'res-save'].forEach((id) => { $(id).textContent = 'Save changes'; });
    } catch (err) {
      if (!again) p.savedId = null;
      toast('The level could not be saved. The browser may be out of space or in private mode.');
    }
  }

  /* ---------- 6. Gameplay ---------- */

  function openGame() {
    const p = project, tr = p.transport, video = p.source === 'youtube';
    $('game-yt').hidden = !video;
    $('game').classList.toggle('with-video', video);
    $('pause').hidden = true;
    show('game');
    if (document.activeElement) document.activeElement.blur();

    const stage = $('stage');
    const coarse = window.matchMedia('(pointer: coarse)').matches;
    const visual = new MP.Visualizer(p.analysis, tr, { style: settings.visual, calm: settings.calm });
    const sides = $('viz'), sc = sides.getContext('2d');
    let roomy = false; // is there space beside the lanes?
    const renderer = new MP.Renderer($('game-canvas'), {
      calm: settings.calm, showKeys: settings.showKeys && !coarse, keys: laneLabels(),
      backdrop: (c, w, h, hitY, now) => visual.draw(c, { x: 0, y: 0, w, h }, hitY, roomy ? 0.16 : 0.34, 'centre', engine, now)
    });
    const drawSides = (now) => {
      const w = sides.clientWidth, h = sides.clientHeight, dpr = Math.min(2, window.devicePixelRatio || 1);
      const s = stage.getBoundingClientRect();
      roomy = s.left > 110 || w - s.right > 110;
      if (sides.width !== Math.round(w * dpr) || sides.height !== Math.round(h * dpr)) { sides.width = Math.round(w * dpr); sides.height = Math.round(h * dpr); }
      sc.setTransform(dpr, 0, 0, dpr, 0, 0);
      sc.clearRect(0, 0, w, h);
      if (!roomy) return;
      const base = s.top + renderer.hitY;
      if (!video) visual.draw(sc, { x: 0, y: 0, w: s.left, h }, base, 0.62, 'left', engine, now);
      visual.draw(sc, { x: s.right, y: 0, w: w - s.right, h }, base, 0.62, 'right', engine, now);
    };
    const engine = new MP.GameEngine(p.level, tr.duration, { noFail: settings.noFail });
    const last = p.level.tiles[p.level.tiles.length - 1];
    const lastEnd = last.t + last.hold;
    const LEAD = 2.6;
    let paused = false, over = false, wakeLock = null, moodAt = 0, timer = 0;

    const songTime = (ms) => tr.time(ms) - offsetSeconds();
    const input = new MP.InputHandler($('game-canvas'), {
      time: songTime,
      press: (lane, t) => engine.press(lane, t),
      release: (lane, t) => engine.release(lane, t)
    });

    const hud = { score: $('hud-score'), combo: $('hud-combo'), acc: $('hud-acc'), health: $('hud-health'), bar: $('hud-progress') };
    const refresh = () => {
      hud.score.textContent = number(engine.score);
      hud.combo.textContent = engine.combo >= 3 ? engine.combo + ' combo' + (engine.multiplier > 1 ? ', ×' + engine.multiplier : '') : '';
      hud.acc.textContent = (engine.accuracy * 100).toFixed(engine.accuracy === 1 ? 0 : 1) + '%';
      hud.health.firstElementChild.style.transform = 'scaleX(' + engine.health / 100 + ')';
      hud.health.classList.toggle('low', engine.health < 30);
      hud.health.style.visibility = settings.noFail ? 'hidden' : '';
    };

    engine.on((type, data) => {
      renderer.event(type, data);
      if (type === 'hit') visual.hit();
      if (type === 'miss') tr.duck();
      if (type === 'end') {
        over = true;
        input.enabled = false;
        tr.onended = null;
        if (data.failed) tr.halt();
        timer = setTimeout(() => openResults(engine.result()), data.failed ? 900 : 700);
      }
      refresh();
    });

    const begin = () => {
      over = false; paused = false;
      input.enabled = true;
      input.releaseAll();
      engine.reset();
      refresh();
      $('pause').hidden = true;
      tr.onended = () => { engine.update(tr.duration - offsetSeconds() + 1); engine.finish(); };
      tr.play(0, LEAD);
    };
    const pause = () => {
      if (paused || over) return;
      paused = true;
      tr.pause();
      input.releaseAll();
      input.enabled = false;
      syncPause();
      $('pause').hidden = false;
      $('pause-title').focus();
    };
    const resume = async () => {
      if (!paused) return;
      if (!video) { try { await MP.audio.wake(); } catch (err) { toast(err.message); return; } }
      paused = false;
      $('pause').hidden = true;
      if (document.activeElement) document.activeElement.blur();
      input.enabled = true;
      tr.resume(1.5);
    };
    const quit = () => { openPreview(); };

    const syncPause = () => {
      $('pause-offset').value = p.options.offset;
      $('out-pause-offset').textContent = (p.options.offset > 0 ? '+' : '') + p.options.offset + ' ms';
      $('pause-volume').value = settings.volume;
      $('out-pause-volume').textContent = Math.round(settings.volume * 100) + '%';
    };
    $('pause-offset').oninput = (e) => { p.options.offset = +e.target.value; p.level.settings.offset = p.options.offset; syncPause(); };
    $('pause-volume').oninput = (e) => { changeVolume(+e.target.value); syncPause(); };
    const names = { off: 'off', spectrum: 'spectrum', wave: 'wave', melody: 'melody' };
    const visualLabel = () => { $('pause-visual').textContent = 'Visualizer: ' + names[settings.visual]; };
    visualLabel();
    $('pause-visual').onclick = () => {
      settings.visual = MP.VISUALS[(MP.VISUALS.indexOf(settings.visual) + 1) % MP.VISUALS.length];
      visual.style = settings.visual;
      MP.storage.saveSettings(settings);
      visualLabel();
    };
    $('hud-pause').onclick = pause;
    $('pause-resume').onclick = resume;
    $('pause-restart').onclick = () => { MP.audio.wake().catch(() => {}).then(begin); };
    $('pause-quit').onclick = quit;
    tr.onpaused = pause;

    const keys = (e) => {
      if (e.repeat || e.ctrlKey || e.metaKey) return;
      const typing = paused && e.target.matches && e.target.matches('button, input');
      const [, , , , pauseKey, restartKey] = settings.keys;
      // Space and Enter still press a focused button in the pause menu.
      const pressing = typing && (e.code === 'Space' || e.code === 'Enter');
      if (e.code === 'Escape' || (e.code === pauseKey.code && !pressing)) { e.preventDefault(); if (paused) resume(); else pause(); }
      else if (e.code === restartKey.code && paused && !pressing) $('pause-restart').click();
    };
    const hidden = () => { if (document.hidden) pause(); };
    window.addEventListener('keydown', keys);
    document.addEventListener('visibilitychange', hidden);
    MP.audio.onInterrupt(() => { if (screen === 'game' && !video) pause(); });
    if (navigator.wakeLock) navigator.wakeLock.request('screen').then((l) => { if (screen === 'game') wakeLock = l; else l.release(); }, () => {});

    frame = () => {
      const raw = tr.time(), t = raw - offsetSeconds();
      if (!paused && !over) {
        engine.update(t);
        if (!over && raw > lastEnd + 3.5) engine.finish();
      }
      const now = engine.status === 'failed' ? engine.failedAt : t;
      const e = energyAt(raw);
      visual.update(raw, e, tr.playing && !over);
      drawSides(now);
      renderer.draw(engine, now, e, input.held);
      hud.bar.style.transform = 'scaleX(' + Math.max(0, Math.min(1, raw / tr.duration)) + ')';
      if (performance.now() - moodAt > 400) { moodAt = performance.now(); $('game').style.setProperty('--mood', e.toFixed(2)); }
    };
    leaveScreen = () => {
      clearTimeout(timer);
      input.dispose(); renderer.dispose();
      window.removeEventListener('keydown', keys);
      document.removeEventListener('visibilitychange', hidden);
      tr.onended = tr.onpaused = null;
      tr.halt();
      if (wakeLock) wakeLock.release().catch(() => {});
    };
    begin();
    // Read-only handle used by the automated tests.
    MP.debug = { visual, engine, transport: tr, songTime, renderer, input };
  }

  /* ---------- 7. Results ---------- */

  function openResults(r) {
    const p = project, failed = r.status === 'failed';
    show('results');
    $('res-song').textContent = p.title + ', ' + p.options.difficulty;
    $('res-rank').textContent = failed ? '✕' : r.rank;
    $('res-rank').classList.toggle('failed', failed);
    $('res-title').textContent = failed ? 'Stopped ' + Math.round(r.progress * 100) + '% of the way through' : r.fullCombo ? 'Not one tile missed' : { S: 'Superb', A: 'Beautifully played', B: 'Well played', C: 'Getting there', D: 'Finished' }[r.rank];
    $('res-score').textContent = number(r.score);
    const previous = p.best && p.best[p.options.difficulty];
    if (failed || settings.noFail) $('res-best').textContent = settings.noFail && !failed ? 'Practice mode, so this is not recorded as a best score.' : previous ? 'Best score ' + number(previous.score) : '';
    else if (!previous || r.score > previous.score) {
      $('res-best').textContent = previous ? 'New best, up from ' + number(previous.score) : 'First score on this level';
      p.best = Object.assign({}, p.best, { [p.options.difficulty]: { score: r.score, accuracy: r.accuracy, rank: r.rank } });
      if (p.savedId) MP.storage.updateBest(p.savedId, p.best);
    } else $('res-best').textContent = 'Best score ' + number(previous.score);
    facts([['accuracy', (r.accuracy * 100).toFixed(1) + '%'], ['longest combo', r.maxCombo], ['perfect', r.counts.perfect], ['great', r.counts.great], ['good', r.counts.good], ['missed', r.counts.miss], ['wrong taps', r.counts.false]], $('res-facts'));

    $('res-timing').hidden = r.timing === null;
    if (r.timing !== null) {
      histogram($('res-hist'), r.errors);
      const ms = Math.round(r.timing * 1000);
      $('res-timing-text').textContent = Math.abs(ms) < 12 ? 'Your timing was centred on the beat.' : 'You tapped about ' + Math.abs(ms) + ' ms ' + (ms > 0 ? 'late' : 'early') + '.';
      const fix = $('res-fix'), shift = Math.round(ms / 5) * 5;
      fix.hidden = Math.abs(ms) < 12;
      fix.textContent = 'Move tiles ' + Math.abs(shift) + ' ms ' + (shift > 0 ? 'later' : 'earlier');
      fix.onclick = () => {
        p.options.offset = Math.max(-200, Math.min(200, p.options.offset + shift));
        p.level.settings.offset = p.options.offset;
        fix.hidden = true;
        toast('Timing offset is now ' + p.options.offset + ' ms for this level');
      };
    }
    $('res-save').textContent = p.savedId ? 'Save changes' : 'Save level';
    $('res-save').onclick = save;
    $('res-again').onclick = () => openGame();
    $('res-edit').onclick = () => openPreview();
  }

  function histogram(canvas, errors) {
    const w = 240, h = 54, dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = w * dpr; canvas.height = h * dpr;
    const c = canvas.getContext('2d');
    c.scale(dpr, dpr);
    const bins = new Array(29).fill(0), lim = MP.WINDOWS.good;
    errors.forEach((e) => { bins[Math.max(0, Math.min(28, Math.round((e / lim + 1) * 14)))]++; });
    const top = Math.max(...bins);
    const bw = w / 29;
    bins.forEach((b, i) => { c.fillStyle = Math.abs(i - 14) <= 4 ? '#e9eef8' : '#7f95b5'; const bh = b / top * (h - 4); c.fillRect(i * bw, h - bh, bw - 2, bh); });
    c.fillStyle = '#d2344a';
    c.fillRect(w / 2 - 1, 0, 2, h);
  }

  /* ---------- 8. Saved levels ---------- */

  let reattach = null;
  async function openSaved() {
    dropProject();
    show('saved');
    const list = await MP.storage.listLevels();
    $('saved-empty').hidden = list.length > 0;
    $('level-list').replaceChildren(...list.map((rec) => {
      const li = document.createElement('li'), info = document.createElement('div'), name = document.createElement('b'), sub = document.createElement('p'), act = document.createElement('div');
      name.textContent = rec.title;
      sub.className = 'quiet';
      const best = rec.best && rec.best[rec.options.difficulty];
      sub.textContent = cap(rec.options.difficulty) + ', ' + number(rec.level.stats.tiles) + ' tiles, ' + clock(rec.duration) + ', ' + rec.analysis.bpm + ' BPM' + (best ? '. Best ' + number(best.score) + ', rank ' + best.rank : '. Not played yet');
      info.append(name, sub);
      act.className = 'actions';
      const button = (text, cls, fn) => { const b = document.createElement('button'); b.className = 'btn ' + cls; b.textContent = text; b.setAttribute('aria-label', text + ' ' + rec.title); b.onclick = () => fn(b); act.append(b); return b; };
      button('Play', 'primary', () => openRecord(rec, true));
      button('Edit', '', () => openRecord(rec, false));
      button('Delete', '', async (b) => {
        if (b.dataset.sure) { await MP.storage.deleteLevel(rec.id); openSaved(); return; }
        b.dataset.sure = '1'; b.textContent = 'Delete for good?';
        setTimeout(() => { delete b.dataset.sure; b.textContent = 'Delete'; }, 3500);
      });
      li.append(info, act);
      return li;
    }));
  }

  async function openRecord(rec, play, file) {
    if (loading) return;
    loading = true;
    try {
      await MP.audio.wake();
      const base = { title: rec.title, songId: rec.songId, source: rec.source, sample: rec.sample, videoId: rec.videoId, savedId: rec.id, best: rec.best };
      if (rec.source === 'youtube') {
        if (MP.youtube.blockedByFile) { toast('YouTube levels need the game opened from a web address.'); return; }
        startProject(base);
        show('generate');
        $('gen-title').textContent = 'Opening video'; $('gen-song').textContent = rec.title; $('gen-stage').textContent = ''; $('gen-error').textContent = ''; $('gen-wave').hidden = true; $('gen-facts').replaceChildren();
        $('gen-cancel').textContent = 'Cancel';
        $('gen-cancel').onclick = openSaved;
        await attachVideo();
      } else {
        let blob = file || (rec.sample ? null : await MP.storage.audioFor(rec.songId));
        let buffer;
        if (rec.sample) buffer = await MP.sampleSong.render();
        else if (!blob) {
          reattach = { rec, play };
          toast('Choose the song file “' + rec.title + '” to continue.');
          $('reattach').click();
          return;
        } else {
          const bytes = await blob.arrayBuffer();
          if (file && MP.audio.fingerprint(bytes) !== rec.songId) { toast('That is a different file from the one this level was made from.'); return; }
          buffer = await MP.audio.decode(bytes);
        }
        startProject(Object.assign(base, { blob, buffer }));
      }
      project.options = Object.assign({}, MP.LEVEL_DEFAULTS, rec.options);
      project.analysis = rec.analysis;
      project.level = rec.level;
      if (rec.peaks) project.peaks = rec.peaks;
      if (play) openGame(); else openPreview();
    } catch (err) {
      if (err.message !== 'Cancelled') { toast(err.message); if (screen !== 'saved') openSaved(); }
    } finally { loading = false; }
  }

  /* ---------- Settings and calibration ---------- */

  function changeVolume(v) {
    settings.volume = v;
    MP.audio.setVolume(v);
    if (project && project.transport && project.transport.setVolume) project.transport.setVolume(v);
    MP.storage.saveSettings(settings);
  }

  function bindSettings() {
    const labels = () => {
      $('out-volume').textContent = Math.round(settings.volume * 100) + '%';
      $('out-global').textContent = (settings.offset > 0 ? '+' : '') + settings.offset + ' ms';
    };
    const sync = () => {
      $('opt-volume').value = settings.volume; $('opt-offset').value = settings.offset;
      document.querySelector('input[name="visual"][value="' + settings.visual + '"]').checked = true;
      $('opt-nofail').checked = settings.noFail; $('opt-calm').checked = settings.calm; $('opt-keys').checked = settings.showKeys;
      labels();
    };
    sync();
    $('opt-volume').oninput = (e) => { changeVolume(+e.target.value); labels(); };
    const store = () => { MP.storage.saveSettings(settings); labels(); };
    $('opt-offset').oninput = (e) => { settings.offset = +e.target.value; store(); };
    $('opt-nofail').onchange = (e) => { settings.noFail = e.target.checked; store(); };
    $('opt-calm').onchange = (e) => { settings.calm = e.target.checked; store(); };
    $('opt-keys').onchange = (e) => { settings.showKeys = e.target.checked; store(); };

    $('opt-visual').onchange = (e) => { settings.visual = e.target.value; store(); };
    bindKeyEditor(store);

    const start = $('cal-start'), tap = $('cal-tap'), text = $('cal-text');
    let run = null;
    const end = () => { if (run) clearTimeout(run.timer); run = null; tap.hidden = true; start.hidden = false; };
    start.onclick = async () => {
      try { await MP.audio.wake(); } catch (err) { text.textContent = err.message; return; }
      MP.audio.setVolume(Math.max(0.3, settings.volume));
      run = { track: MP.audio.clickTrack(12, 0.6), errors: [] };
      start.hidden = true; tap.hidden = false; tap.focus();
      text.textContent = 'Tap the button or press any key on each click.';
      run.timer = setTimeout(() => {
        const e = run.errors.sort((a, b) => a - b);
        end();
        MP.audio.setVolume(settings.volume);
        if (e.length < 6) { text.textContent = 'Only ' + e.length + ' taps landed near a click. Try again with the sound on.'; return; }
        settings.offset = Math.max(-250, Math.min(250, Math.round(e[Math.floor(e.length / 2)] * 200) * 5));
        $('opt-offset').value = settings.offset;
        store();
        text.textContent = 'Set to ' + settings.offset + ' ms from ' + e.length + ' taps.';
      }, (0.8 + 12 * 0.6 + 0.3) * 1000);
    };
    const mark = (e) => {
      if (!run) return;
      e.preventDefault();
      const now = performance.now();
      const at = run.track.clock.at(e.timeStamp > 0 && now - e.timeStamp < 250 && now >= e.timeStamp ? e.timeStamp : now) - run.track.latency();
      let best = 1;
      for (const t of run.track.times) if (Math.abs(at - t) < Math.abs(best)) best = at - t;
      if (Math.abs(best) < 0.28) run.errors.push(best);
    };
    tap.addEventListener('pointerdown', mark);
    $('settings').addEventListener('keydown', (e) => { if (run && !e.repeat && e.key !== 'Escape' && e.key !== 'Tab') mark(e); });
    $('settings').addEventListener('close', () => { end(); MP.audio.setVolume(settings.volume); });
    MP.openSettings = () => { sync(); $('settings').showModal(); };
  }

  /* ---------- Custom keys ---------- */

  const ACTIONS = ['Lane 1', 'Lane 2', 'Lane 3', 'Lane 4', 'Pause', 'Restart (when paused)'];

  /** Show the chosen keys everywhere a key is mentioned. */
  function paintKeys() {
    const labels = laneLabels();
    for (const id of ['menu', 'difficulty']) $(id).querySelectorAll('.tile kbd').forEach((k, i) => { k.textContent = labels[i]; });
    $('pads').querySelectorAll('i').forEach((k, i) => { k.textContent = labels[i]; });
    $('tap-keys').textContent = labels.join(' ');
  }

  /** A readable name for a key on the player's own keyboard layout. */
  function keyName(e) {
    const named = { Space: 'Space', ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', ShiftLeft: 'Left Shift', ShiftRight: 'Right Shift', Enter: 'Enter', Backspace: 'Backspace' };
    if (named[e.code]) return named[e.code];
    if (/^Numpad/.test(e.code)) return 'Num ' + (e.key.length === 1 ? e.key : e.code.slice(6));
    return e.key.length === 1 ? e.key.toLocaleUpperCase() : e.code.replace(/^(Key|Digit)/, '');
  }

  function bindKeyEditor(store) {
    const row = $('key-row'), text = $('key-text');
    const IDLE = 'Choose a key to change it.';
    let waiting = -1, captured = '';
    const buttons = ACTIONS.map((name, i) => {
      const b = document.createElement('button'), key = document.createElement('b'), small = document.createElement('small');
      b.type = 'button'; small.textContent = name;
      b.append(key, small);
      b.onclick = () => { waiting = waiting === i ? -1 : i; paint(); text.textContent = waiting < 0 ? IDLE : 'Press the new key for ' + name.toLowerCase() + ', or Esc to keep it.'; };
      row.append(b);
      return b;
    });
    const paint = () => {
      buttons.forEach((b, i) => {
        b.classList.toggle('waiting', i === waiting);
        b.firstChild.textContent = i === waiting ? '…' : settings.keys[i].label;
        b.setAttribute('aria-label', ACTIONS[i] + ', ' + (i === waiting ? 'waiting for a key' : settings.keys[i].label));
      });
      paintKeys();
    };
    const apply = () => { MP.bindKeys(settings.keys); store(); paint(); };
    // Capture phase, so the dialog neither closes on Esc nor presses buttons.
    window.addEventListener('keydown', (e) => {
      if (waiting < 0 || !$('settings').open) return;
      e.preventDefault(); e.stopImmediatePropagation();
      if (e.repeat) return;
      if (e.code === 'Escape') { waiting = -1; paint(); text.textContent = IDLE; return; }
      if (!e.code || /^(Control|Alt|Meta|Tab|CapsLock|F\d+|ContextMenu|OS)/.test(e.code) || e.key === 'Dead') { text.textContent = 'That key belongs to the browser or system. Try another.'; return; }
      const i = waiting, other = settings.keys.findIndex((k) => k.code === e.code);
      const mine = settings.keys[i], fresh = { code: e.code, label: keyName(e) };
      // A key already in use swaps places, so nothing is left without one.
      if (other >= 0 && other !== i) settings.keys[other] = mine;
      settings.keys[i] = fresh;
      waiting = -1;
      captured = e.code;
      apply();
      text.textContent = other >= 0 && other !== i ? ACTIONS[i] + ' is now ' + fresh.label + ', and ' + ACTIONS[other].toLowerCase() + ' is ' + mine.label + '.' : ACTIONS[i] + ' is now ' + fresh.label + '.';
    }, true);
    // The release of a just-chosen Space must not press the focused button.
    window.addEventListener('keyup', (e) => { if (captured && e.code === captured) { captured = ''; e.preventDefault(); } }, true);
    $('key-reset').onclick = () => { settings.keys = MP.storage.defaultKeys(); waiting = -1; apply(); text.textContent = 'Keys are back to D F J K.'; };
    $('settings').addEventListener('close', () => { waiting = -1; paint(); text.textContent = IDLE; });
    paint();
  }

  /* ---------- Wiring ---------- */

  function strike(button) {
    button.classList.add('struck');
    setTimeout(() => {
      if (button.dataset.go) navigate(button.dataset.go);
      else if (button.dataset.difficulty) chooseDifficulty(button.dataset.difficulty);
      else if (button.dataset.act === 'sample') playSample();
      else if (button.dataset.act === 'settings') { button.classList.remove('struck'); MP.openSettings(); }
    }, 140);
  }

  function chooseDifficulty(d) {
    project.options.difficulty = settings.difficulty = d;
    MP.storage.saveSettings(settings);
    generate();
  }

  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-go], [data-act], [data-difficulty]');
    if (!el) return;
    if (el.classList.contains('tile')) { if (!el.classList.contains('struck')) strike(el); return; }
    if (el.dataset.go) navigate(el.dataset.go);
    else if (el.dataset.act === 'leave-tap') openListen();
    else if (el.dataset.act === 'leave-preview') { if (project.savedId) openSaved(); else openDifficulty(); }
    else if (el.dataset.act === 'leave-difficulty') {
      if (project.sample) goMenu();
      else if (project.source === 'youtube') openListen();
      else { dropProject(); openImport(); }
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || $('settings').open) return;
    if (screen !== 'menu' && screen !== 'difficulty') return;
    const i = settings.keys.findIndex((k, n) => n < 4 && k.code === e.code);
    // Enter and Space keep pressing whatever has focus.
    if (i < 0 || ((e.code === 'Enter' || e.code === 'Space') && e.target.closest && e.target.closest('button'))) return;
    const tile = $(screen).querySelectorAll('.tile')[i];
    if (!tile.classList.contains('struck')) strike(tile);
  });

  $('file').addEventListener('change', (e) => { importFile(e.target.files[0]); e.target.value = ''; });
  $('reattach').addEventListener('change', (e) => {
    const file = e.target.files[0], want = reattach;
    e.target.value = ''; reattach = null;
    if (file && want) openRecord(want.rec, want.play, file);
  });
  const drop = $('drop');
  // A file dropped anywhere would otherwise navigate away from the game.
  window.addEventListener('dragover', (e) => { e.preventDefault(); if (screen === 'import') drop.classList.add('over'); });
  window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) drop.classList.remove('over'); });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('over');
    if (screen === 'import' && e.dataTransfer.files[0]) importFile(e.dataTransfer.files[0]);
  });
  $('yt-form').addEventListener('submit', (e) => { e.preventDefault(); openYouTube($('yt-url').value); });

  bindSettings();
  if (document.fonts && document.fonts.load) document.fonts.load('italic 500 30px "Bodoni Moda"').catch(() => {});
  goMenu();
  requestAnimationFrame(loop);
})();
