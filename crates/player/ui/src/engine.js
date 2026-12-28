// Two decks feeding one sound graph, so a song can start before the last one has finished.
// Each deck has its own levelling and fade gain; both share the equalizer and master volume.
import { measure } from './waveform.js';

const first = document.getElementById('audio-player');
const second = first.cloneNode();
second.id = 'audio-player-2';
first.after(second);
const decks = [first, second];
// Files come from the asset origin; without CORS the audio graph gets silence.
decks.forEach(deck => { deck.crossOrigin = 'anonymous'; });

let active = 0;
export const current = () => decks[active];

/** Songs whose files must not be rewritten: playing, current or lined up next. */
export const busyTracks = () => decks
  .filter(d => d.dataset.trackId && (d === decks[active] || !d.paused || d.currentTime === 0))
  .map(d => d.dataset.trackId);

/** Drops a finished song from the spare deck, so a rewritten file is loaded afresh. */
export function release(ids) {
  const spare = decks[1 - active];
  if (!ids.includes(spare.dataset.trackId) || !spare.paused) return;
  delete spare.dataset.trackId;
  spare.removeAttribute('src');
  spare.load();
}
const idle = () => decks[1 - active];

/** Listens on both decks but reports only the one being heard. */
export function on(name, handler) {
  decks.forEach(deck => deck.addEventListener(name, event => {
    if (deck === current()) handler(event);
  }));
}

export const BANDS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
export const PRESETS = {
  Flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  'Bass Boost': [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
  'Treble Boost': [0, 0, 0, 0, 0, 1, 2, 4, 5, 6],
  Vocal: [-2, -2, -1, 1, 3, 4, 3, 2, 0, -1],
  Rock: [4, 3, 2, 0, -1, 0, 2, 3, 4, 4],
  Pop: [-1, 0, 2, 3, 4, 3, 1, 0, -1, -1],
  Classical: [3, 2, 1, 0, 0, 0, -1, -1, 1, 2],
  Loudness: [5, 4, 1, 0, -1, 0, 0, 1, 3, 4],
};

const DEFAULTS = { eq: false, bands: PRESETS.Flat, gapless: true, crossfade: 0, level: false };
export const sound = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('spindle.sound') || '{}') };

let context = null;
let filters = [];
let preamp = null;
let master = null;
let analyser = null;
const gains = new Map(); // deck -> { level, fade }
let volume = 1;

export const getAnalyser = () => analyser;

export function ensureGraph() {
  if (!context) {
    context = new (window.AudioContext || window.webkitAudioContext)();
    preamp = context.createGain();
    analyser = context.createAnalyser();
    analyser.fftSize = 64;
    master = context.createGain();
    filters = BANDS.map((frequency, i) => {
      const filter = context.createBiquadFilter();
      filter.type = i === 0 ? 'lowshelf' : i === BANDS.length - 1 ? 'highshelf' : 'peaking';
      filter.frequency.value = frequency;
      filter.Q.value = 1.2;
      return filter;
    });
    [preamp, ...filters, analyser, master, context.destination].reduce((from, to) => (from.connect(to), to));
    decks.forEach(deck => {
      const level = context.createGain();
      const fade = context.createGain();
      context.createMediaElementSource(deck).connect(level).connect(fade).connect(preamp);
      gains.set(deck, { level, fade });
    });
    applyEqualizer();
    decks.forEach(applyLevel);
    setVolume(volume);
  }
  if (context.state === 'suspended') context.resume();
}

// WebKit ignores the element's own volume once its sound runs through the graph.
export function setVolume(value) {
  volume = value;
  decks.forEach(deck => { deck.volume = master ? 1 : value; });
  if (master) master.gain.value = value;
}

export function saveSound() {
  localStorage.setItem('spindle.sound', JSON.stringify(sound));
  applyEqualizer();
  decks.forEach(applyLevel);
}

function applyEqualizer() {
  if (!context) return;
  filters.forEach((filter, i) => { filter.gain.value = sound.eq ? sound.bands[i] : 0; });
  // Turned down by the largest boost, so raising a band cannot clip.
  const boost = sound.eq ? Math.max(0, ...sound.bands) : 0;
  preamp.gain.value = 10 ** (-boost / 20);
}

// ---- Volume levelling ----------------------------------------------------

const TARGET = 0.16; // about -16 dB average
const levels = JSON.parse(localStorage.getItem('spindle.levels') || '{}');

function levelFor(id) {
  const found = levels[id];
  if (!sound.level || !found?.[0]) return 1;
  const [rms, peak] = found;
  // Never amplify past the loudest sample.
  return Math.max(0.25, Math.min(TARGET / rms, 1 / (peak || 1), 2.5));
}

function applyLevel(deck) {
  const nodes = gains.get(deck);
  if (nodes) nodes.level.gain.value = levelFor(deck.dataset.trackId);
  const id = deck.dataset.trackId;
  if (!sound.level || !id || levels[id] || !deck.getAttribute('src')) return;
  levels[id] = [0, 0]; // being measured
  measure(deck.getAttribute('src')).then(({ rms, peak }) => {
    levels[id] = [+rms.toFixed(4), +peak.toFixed(4)];
    localStorage.setItem('spindle.levels', JSON.stringify(levels));
    decks.filter(d => d.dataset.trackId === id).forEach(applyLevel);
  }).catch(() => { delete levels[id]; });
}

// ---- Decks ---------------------------------------------------------------

function fade(deck, from, to, seconds) {
  const nodes = gains.get(deck);
  if (!nodes) return;
  const { gain } = nodes.fade;
  gain.cancelScheduledValues(context.currentTime);
  gain.setValueAtTime(from, context.currentTime);
  if (seconds) gain.linearRampToValueAtTime(to, context.currentTime + seconds);
  else gain.setValueAtTime(to, context.currentTime);
}

let stopOutgoing = 0;

/** Silences the song that was fading out, if any, and brings the heard one to full. */
export function settle() {
  clearTimeout(stopOutgoing);
  idle().pause();
  fade(current(), 1, 1, 0);
}

function load(deck, id, src) {
  if (deck.dataset.trackId === id && deck.getAttribute('src') === src) {
    deck.currentTime = 0;
    return;
  }
  deck.dataset.trackId = id;
  deck.src = src;
  deck.load();
  applyLevel(deck);
}

/** Puts a song on the deck being heard. */
export function cue(id, src) {
  settle();
  load(current(), id, src);
}

/** Gets the next song ready on the spare deck. */
export function preload(id, src) {
  if (idle().paused && idle().dataset.trackId !== id) load(idle(), id, src);
}

/** Starts the next song on the spare deck while the current one plays out or fades. */
export function handOver(id, src, seconds) {
  clearTimeout(stopOutgoing);
  const leaving = current();
  load(idle(), id, src);
  active = 1 - active;
  const arriving = current();
  fade(arriving, seconds ? 0 : 1, 1, seconds);
  if (seconds) {
    fade(leaving, 1, 0, seconds);
    stopOutgoing = setTimeout(() => leaving.pause(), seconds * 1000 + 100);
  }
  return arriving;
}
