# Rhythm-Tile
**Rhythm Tile** is a music-based rhythm game where you turn your favourite songs into playable piano-tile levels. Upload a song, generate a level, and test your timing, precision, and reflexes. 🎹

**Play it:** https://okyanus-11.github.io/Rhythm-Tile/

The tiles follow the melody: when the tune goes up, they step right; when it goes down, they step left.

Plain HTML, CSS and JavaScript: no build step, no backend, no libraries.

## Start

Open `index.html` in a current Chrome, Edge, Firefox or Safari. Choose an audio file, pick a difficulty, play.

Keys: **D F J K** (or 1 2 3 4) for the lanes, **Esc** or **Space** to pause, **R** to restart while paused. All except Esc can be changed in Settings. Mouse and multi-touch work too.

The visualizer has three styles: spectrum, wave and melody. Change it in Settings or from the pause menu.

## YouTube links need a web address

YouTube's embedded player refuses pages opened as files (`file://`). Put the folder on any static host:

- **GitHub Pages:** push this repository, then open *Settings → Pages*, choose *Deploy from a branch*, and pick `main` and `/ (root)`. The game appears at `https://<name>.github.io/<repository>/` after a minute or two.
- **Netlify Drop:** drag the folder onto app.netlify.com/drop.
- **VS Code:** install the Live Server extension, right-click `index.html`, choose *Open with Live Server*.
- **Terminal:** run `npx serve` or `python3 -m http.server 8000` in the folder and open the address it prints (or `http://localhost:8000`).

The level is built automatically in Chrome and Edge on a computer. Press *Listen and build level* and allow this tab to be shared with its sound on. The official player plays the video once, the game listens to its own tab, and the same analysis used for audio files finds the notes. The sound stays in memory until the notes are found and is never saved.

It takes as long as the song, because the video has to play.

Firefox, Safari and phones cannot listen to a tab. There the game listens through the microphone: play the video through speakers in a quiet room. Firefox on Linux usually offers a "Monitor of ..." input, which hears the computer directly. An audio file always gives the best result.

## How a level is made

1. The file is decoded at a fixed 44.1 kHz, so results do not depend on the sound card, then reduced to mono 22.05 kHz.
2. A Web Worker runs a 1024-point FFT every 5.8 ms, groups it into 40 bands and measures how much new energy appears in each (spectral flux).
3. Peaks become note onsets, and each is moved to the steepest energy rise in the waveform.
4. Autocorrelation gives the tempo, dynamic programming follows the beat, and a regular grid is fitted when the song has one. Bass and harmony changes mark the bars.
5. The leading voice is followed through the whole song. Every 23 ms, each semitone is scored by how well a harmonic series fits the tones in the spectrum. Held chords and looping patterns are played down, notes that have just appeared are played up, and a Viterbi search finds the single most convincing line.
6. The line is cut into notes and matched with the attacks, so each tile knows whether it is melody or accompaniment. Notes that start without an attack (slurs) are added, and vibrato is ignored.
7. `level-generator.js` picks notes by strength, place in the bar and role in the melody, then plans lanes for the whole song at once: up is right, down is left, repeats stay put, leaps travel further. Limits on speed, same-lane repeats and hand load always hold. There are no random numbers: the same file and settings give the same level.

*Tiles play* in the editor chooses between melody, mixed and rhythm.

### How well it follows a melody

Measured on arrangements rendered with sampled instruments, where every melody note is known. The three songs in this table were not used for tuning. Figures are for Normal difficulty.

| | Before melody tracking | Now |
|---|---|---|
| Lanes move the same way as the melody | 52% | 94% |
| Tiles that land on a melody note | 63% | 76% |

It is weakest when the lead is quieter than thick chords around it. In one such test, the lanes matched 61% of the time.

## Timing

`AudioContext.currentTime` is the only clock. Tile positions are calculated from it every frame, and taps are judged at the time the input event happened, not when a frame was drawn. If tiles feel early or late (common with Bluetooth), open Settings and choose *Measure it*.

| Judgement | Window |
|---|---|
| Perfect | ±50 ms |
| Great | ±95 ms |
| Good | ±145 ms |

## Files

| File | Job |
|---|---|
| `js/app.js` | Screens and flow |
| `js/audio-engine.js` | Decoding, playback, song clock |
| `js/audio-analyzer.js` | Spectra, melody, silence, worker |
| `js/beat-detector.js` | Onsets, tempo, beats, bars |
| `js/level-generator.js` | Analysis to tiles |
| `js/game-engine.js` | Judging, score, health |
| `js/renderer.js` | Canvas drawing |
| `js/visualizer.js` | Spectrum, wave and melody visuals |
| `js/input-handler.js` | Key bindings, mouse, touch |
| `js/storage.js` | IndexedDB and localStorage |
| `js/youtube.js` | Link parsing and the official player |
| `js/tab-listener.js` | Listens to the tab while a video plays |
| `js/sample-song.js` | Synthesises the built-in étude as sound |

Scripts are classic, not ES modules, because browsers block modules on `file://`.

## Limits

- Up to 15 minutes or 200 MB per song.
- Copy-protected files cannot be decoded. OGG and FLAC support varies in older Safari versions.
- Very fast songs may be counted at half tempo. Tiles still sit on the notes.
- Saved levels and songs live in this browser only. Clearing site data removes them.

Fonts: Bodoni Moda and Hanken Grotesk, both under the SIL Open Font License (`assets/fonts`).

## License

MIT, see `LICENSE`. The fonts keep their own license.
