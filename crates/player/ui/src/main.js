const { invoke, convertFileSrc } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
import { icon, hydrateIcons } from './icons.js';
import { applyColumnWidths, bindPager, mountTrackTable, pageSlice, pagerHtml, resetPage, showMenu, showPageOf, tableOrder } from './table.js';
import { createWaveform, drawPreview, SEEK_STYLES } from './waveform.js';
import * as engine from './engine.js';
import { createQueue } from './queue.js';
import { createListening } from './listening.js';
import { createPages } from './pages.js';

let state = {
  settings: null,
  currentView: 'library',
  musicPath: '',
  library: { tracks: [], albums: [], artists: [] },
  player: { track: null, playing: false, currentTime: 0, duration: 0, volume: 1, muted: false },
  queue: [],
  queueIndex: 0,
  navHistory: [],
  selectedTracks: new Set(),
  currentDetailContext: null,
  playlists: [],
  visualizerTheme: 'classic',
  scrollPositions: {},
  settingsSection: 'appearance',
};

const VISUALIZER_THEMES = ['classic', 'bars', 'wave', 'circular', 'mirrored', 'gradient'];
const THEMES = {
  system: ['System', 'linear-gradient(90deg, #f5f5f7 50%, #2c2c2e 50%)'],
  light: ['Light', 'linear-gradient(135deg, #f5f5f7, #d2d2d7)'],
  dark: ['Dark', 'linear-gradient(135deg, #3a3a3c, #1d1d1f)'],
  midnight: ['Midnight', 'linear-gradient(135deg, #1e1e24, #0a0a0c)'],
  aurora: ['Aurora', 'linear-gradient(135deg, #0b1f2a, #1d6b63 55%, #7b4fd6)'],
  sunset: ['Sunset', 'linear-gradient(135deg, #ffb36b, #ff5e7e 55%, #6a3093)'],
  ocean: ['Ocean', 'linear-gradient(135deg, #061a33, #0b5c8c 60%, #2ec5ce)'],
  forest: ['Forest', 'linear-gradient(135deg, #0d1f16, #1f5c3a 60%, #a3c96a)'],
  rose: ['Rose', 'linear-gradient(135deg, #fff0f4, #ffc2d4 55%, #e8628c)'],
};
let previewId = null;
const SETTINGS_SECTIONS = [
  ['appearance', 'palette', 'Appearance'],
  ['visualizer', 'bars', 'Audio Visualizer'],
  ['playhead', 'play', 'Playhead Visualizers'],
  ['library', 'music', 'Music Library'],
  ['sound', 'volume', 'Sound'],
  ['updates', 'download', 'Updates'],
  ['lastfm', 'lyrics', 'Last.fm'],
  ['system', 'monitor', 'System'],
];
let libraryCheckInterval = null;

// The deck being heard; it changes when one song hands over to the next.
let audio = engine.current();
let waveform = null;
let animationId = null;

async function bootstrap() {
  hydrateIcons();
  applyColumnWidths();
  const data = await invoke('bootstrap');
  state.settings = data.settings;
  state.musicPath = data.music_path;
  state.visualizerTheme = data.settings.visualizer || 'classic';

  document.body.classList.add(`theme-${data.settings.theme}`);
  if (data.platform === 'macos') document.body.classList.add('macos');
  if (data.native_glass) document.body.classList.add('native-glass');

  setupEventListeners();
  setupTauriListeners();
  setupPlayer();
  listening.setup();
  pages.setup();
  setupNowPlaying();
  setupListActions();
  renderLibrary();
  loadPlaylists();
  // Quietly: there may be no connection, or nothing published yet.
  invoke('check_update')
    .then(version => version && offerUpdate(version))
    .catch(err => console.warn('Update check:', err));

  if (state.settings.library_paths.length) {
    // Catches files added or removed while the app was closed.
    // Lyrics still waiting from last time are written before anything is opened.
    invoke('flush_lyrics', { busy: [] })
      .catch(err => console.warn('Saving lyrics:', err))
      .then(loadLibrary).then(() => listening.resume()).then(syncLibrary);
    startLibraryWatcher();
  }
}

async function offerUpdate(version) {
  const ok = await ask({ title: 'Update Available', message: `Spindle ${version} is ready. Install it and restart?`, okLabel: 'Install' });
  if (!ok) return;
  toast('Downloading the update…');
  try {
    await invoke('install_update');
  } catch (err) {
    toast(`Update failed: ${err}`, 'error');
  }
}

function startLibraryWatcher() {
  if (libraryCheckInterval) clearInterval(libraryCheckInterval);
  libraryCheckInterval = setInterval(async () => {
    try {
      if (await invoke('check_library_changes')) await syncLibrary();
    } catch (err) {
      console.error('Library check failed:', err);
    }
  }, 2000);
}

let librarySync = null;
let librarySyncAgain = false;

// Rescans quietly and redraws only if something changed. Calls made while a
// scan is running are folded into one more pass.
function syncLibrary() {
  if (librarySync) {
    librarySyncAgain = true;
    return librarySync;
  }
  librarySync = (async () => {
    try {
      do {
        librarySyncAgain = false;
        if (await scanFolders()) await loadLibrary();
      } while (librarySyncAgain);
      return true;
    } catch (err) {
      console.error('Library sync failed:', err);
      toast(`Scan failed: ${err}`, 'error');
      return false;
    } finally {
      librarySync = null;
    }
  })();
  return librarySync;
}

// Redraws whichever library page is open, keeping scroll, filter and selection.
async function refreshLibraryView() {
  const view = state.currentView;
  const pane = document.getElementById(`view-${view}`);
  const scrollTop = pane.scrollTop;
  const ids = new Set(state.library.tracks.map(t => t.id));
  state.selectedTracks.forEach(id => { if (!ids.has(id)) state.selectedTracks.delete(id); });

  const context = state.currentDetailContext;
  if (view === 'library') {
    renderLibrary();
  }
  else if (view === 'albums') renderAlbums();
  else if (view === 'artists') renderArtists();
  else if (view === 'genres') renderGenres();
  else if (view === 'lib-smart') listening.renderSmart();
  else if (view === 'lib-dupes') listening.renderDuplicates();
  else if (view === 'lib-genre') openLibGenre(context.genre, true);
  else if (view === 'lib-album') await openLibAlbum(context.album, context.artist, true);
  else if (view === 'lib-artist') await openLibArtist(context.artist, true);
  else if (view === 'lib-playlist') await openLibPlaylist(context.playlistId, true);
  else return;

  if (state.currentView === view) pane.scrollTop = scrollTop;
}

function setupEventListeners() {
  document.getElementById('btn-sidebar').addEventListener('click', toggleSidebar);
  document.querySelectorAll('[data-back]').forEach(btn => btn.addEventListener('click', goBack));
  document.getElementById('btn-add-playlist').addEventListener('click', createNewPlaylist);

  document.querySelectorAll('.nav-item[data-view]').forEach(btn => {
    btn.addEventListener('click', () => showView(btn.dataset.view));
  });

  const libSearch = document.getElementById('library-search');
  libSearch.addEventListener('input', () => {
    resetPage('songs');
    renderLibrary();
  });
  const albumSearch = document.getElementById('album-search');
  albumSearch.addEventListener('input', () => {
    resetPage('albums');
    crateFront = 0;
    renderAlbums();
  });
  document.addEventListener('contextmenu', onContextMenu);

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !document.querySelector('.modal-overlay')) clearSelection();
    if ((e.metaKey || e.ctrlKey) && e.key === 'f') {
      e.preventDefault();
      focusFilter();
    }
    if (e.code === 'Space' && !['INPUT', 'SELECT'].includes(e.target.tagName)) {
      e.preventDefault();
      togglePlayback();
    }
  });
}

// Puts the cursor in the filter box of the albums page, or else the songs page.
function focusFilter() {
  if (state.currentView !== 'albums') showView('library');
  document.getElementById(state.currentView === 'albums' ? 'album-search' : 'library-search').focus();
}

async function setupTauriListeners() {
  await listen('menu', e => {
    const id = e.payload;
    if (id === 'find') focusFilter();
    else if (id === 'settings') showView('settings');
    else if (id === 'toggle-sidebar') toggleSidebar();
    else if (id.startsWith('theme-')) {
      const theme = id.replace('theme-', '');
      setTheme(theme);
    }
  });

}

function setupPlayer() {
  const playBtn = document.getElementById('btn-play');
  const prevBtn = document.getElementById('btn-prev');
  const nextBtn = document.getElementById('btn-next');
  const seekBar = document.getElementById('player-seek');
  const volumeBar = document.getElementById('player-volume');
  const volumeBtn = document.getElementById('btn-volume');

  playBtn.addEventListener('click', togglePlayback);
  prevBtn.addEventListener('click', playPrevious);
  nextBtn.addEventListener('click', playNext);

  waveform = createWaveform(document.getElementById('waveform'));
  engine.on('play', () => waveform.setPlaying(true));
  engine.on('pause', () => waveform.setPlaying(false));
  // The record on a detail page turns only while something is playing.
  engine.on('play', () => document.body.classList.add('playing'));
  engine.on('play', markPlayingRecord);
  engine.on('pause', () => document.body.classList.remove('playing'));
  // The tonearm works inwards from the edge (34deg) to the label (52deg) over the track.
  engine.on('timeupdate', () => {
    const done = audio.duration > 0 && Number.isFinite(audio.duration) ? audio.currentTime / audio.duration : 0;
    document.body.style.setProperty('--arm', `${34.3 + 18.2 * done}deg`);
  });

  seekBar.addEventListener('input', () => {
    if (!audio.duration) return;
    audio.currentTime = (seekBar.value / 100) * audio.duration;
    waveform.setProgress(seekBar.value / 100);
  });

  volumeBar.addEventListener('input', () => {
    state.player.volume = volumeBar.value / 100;
    state.player.muted = false;
    applyVolume();
  });

  volumeBtn.addEventListener('click', () => {
    state.player.muted = !state.player.muted;
    applyVolume();
  });

  document.querySelector('.player-visualizer')?.addEventListener('click', cycleVisualizerTheme);

  engine.on('timeupdate', () => {
    state.player.currentTime = audio.currentTime;
    // A song readied on the spare deck reported its length before it was the one heard.
    state.player.duration = Number.isFinite(audio.duration) ? audio.duration : 0;
    updatePlayerProgress();
  });

  engine.on('loadedmetadata', () => {
    state.player.duration = audio.duration;
    updatePlayerProgress();
  });

  engine.on('ended', () => {
    document.getElementById('player').classList.remove('playing');
    advance();
  });
  engine.on('timeupdate', planHandOver);
  engine.on('seeking', cancelHandOver);
  engine.on('pause', () => {
    // A finished song also reports a pause; anything else stops a fade in progress.
    if (audio.ended) return;
    cancelHandOver();
    engine.settle();
  });

  engine.on('play', () => {
    state.player.playing = true;
    playBtn.innerHTML = icon('pause');
    document.getElementById('player').classList.add('playing');
    startVisualizer();
  });

  engine.on('pause', () => {
    state.player.playing = false;
    playBtn.innerHTML = icon('play');
    document.getElementById('player').classList.remove('playing');
    stopVisualizer();
  });
}

function startVisualizer() {
  try {
    engine.ensureGraph();
  } catch (e) {
    console.warn('Could not setup audio context:', e);
    return;
  }
  stopVisualizer();
  drawVisualizer();
}

function stopVisualizer() {
  if (animationId) {
    cancelAnimationFrame(animationId);
    animationId = null;
  }
}

function drawVisualizer() {
  const canvas = document.getElementById('visualizer');
  const analyser = engine.getAnalyser();
  if (!canvas || !analyser) return;

  const rect = canvas.parentElement.getBoundingClientRect();
  canvas.width = rect.width;
  canvas.height = rect.height;

  const ctx = canvas.getContext('2d');
  const width = canvas.width;
  const height = canvas.height;

  const dataArray = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteFrequencyData(dataArray);
  ctx.clearRect(0, 0, width, height);

  renderVisualizer(state.visualizerTheme, ctx, dataArray, width, height, accentColor());

  animationId = requestAnimationFrame(drawVisualizer);
}

function accentColor() {
  return getComputedStyle(document.body).getPropertyValue('--accent').trim() || '#ff2d55';
}

function renderVisualizer(style, ctx, data, width, height, accent) {
  switch (style) {
    case 'classic':
      drawClassicVisualizer(ctx, data, width, height, accent);
      break;
    case 'wave':
      drawWaveVisualizer(ctx, data, width, height, accent);
      break;
    case 'circular':
      drawCircularVisualizer(ctx, data, width, height, accent);
      break;
    case 'mirrored':
      drawMirroredVisualizer(ctx, data, width, height, accent);
      break;
    case 'gradient':
      drawGradientVisualizer(ctx, data, width, height, accent);
      break;
    default:
      drawBarsVisualizer(ctx, data, width, height, accent);
  }
}

function drawClassicVisualizer(ctx, data, width, height, accent) {
  const barCount = 24;
  const totalGap = (barCount - 1) * 2;
  const barWidth = Math.max(2, (width - totalGap) / barCount);
  const gap = 2;

  for (let i = 0; i < barCount; i++) {
    const dataIndex = Math.floor(i * data.length / barCount);
    const value = data[dataIndex];
    const barHeight = Math.max(2, (value / 255) * height * 0.95);
    const x = i * (barWidth + gap);
    const y = height - barHeight;

    const gradient = ctx.createLinearGradient(x, height, x, y);
    gradient.addColorStop(0, accent);
    gradient.addColorStop(0.4, accent);
    gradient.addColorStop(0.7, '#ffcc00');
    gradient.addColorStop(1, '#ff4444');

    ctx.fillStyle = gradient;
    ctx.globalAlpha = 0.9;
    ctx.fillRect(x, y, barWidth, barHeight);

    ctx.fillStyle = '#fff';
    ctx.globalAlpha = 0.9;
    ctx.fillRect(x, y, barWidth, 2);
  }
}

function drawBarsVisualizer(ctx, data, width, height, accent) {
  const barCount = Math.floor(width / 4);
  const barWidth = 2;
  const gap = 2;

  for (let i = 0; i < barCount; i++) {
    const dataIndex = Math.floor(i * data.length / barCount);
    const value = data[dataIndex];
    const barHeight = (value / 255) * height * 0.9;
    const x = i * (barWidth + gap);
    const y = (height - barHeight) / 2;

    ctx.fillStyle = accent;
    ctx.globalAlpha = 0.7;
    ctx.beginPath();
    ctx.roundRect(x, y, barWidth, barHeight, 1);
    ctx.fill();
  }
}

function drawWaveVisualizer(ctx, data, width, height, accent) {
  ctx.beginPath();
  ctx.moveTo(0, height / 2);
  ctx.strokeStyle = accent;
  ctx.lineWidth = 2;
  ctx.globalAlpha = 0.8;

  const sliceWidth = width / data.length;
  let x = 0;

  for (let i = 0; i < data.length; i++) {
    const v = data[i] / 255;
    const y = (1 - v) * height * 0.4 + height * 0.3;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
    x += sliceWidth;
  }

  ctx.stroke();
}

function drawCircularVisualizer(ctx, data, width, height, accent) {
  const centerX = width / 2;
  const centerY = height / 2;
  const radius = Math.min(width, height) * 0.3;
  const barCount = 32;

  for (let i = 0; i < barCount; i++) {
    const dataIndex = Math.floor(i * data.length / barCount);
    const value = data[dataIndex];
    const barHeight = (value / 255) * radius * 0.8;

    const angle = (i / barCount) * Math.PI * 2 - Math.PI / 2;
    const x1 = centerX + Math.cos(angle) * radius;
    const y1 = centerY + Math.sin(angle) * radius;
    const x2 = centerX + Math.cos(angle) * (radius + barHeight);
    const y2 = centerY + Math.sin(angle) * (radius + barHeight);

    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2;
    ctx.globalAlpha = 0.7;
    ctx.stroke();
  }
}

function drawMirroredVisualizer(ctx, data, width, height, accent) {
  const barCount = Math.floor(width / 4);
  const barWidth = 2;
  const gap = 2;

  for (let i = 0; i < barCount; i++) {
    const dataIndex = Math.floor(i * data.length / barCount);
    const value = data[dataIndex];
    const barHeight = (value / 255) * height * 0.45;
    const x = i * (barWidth + gap);

    ctx.fillStyle = accent;
    ctx.globalAlpha = 0.7;
    ctx.beginPath();
    ctx.roundRect(x, height / 2 - barHeight, barWidth, barHeight, 1);
    ctx.fill();
    ctx.beginPath();
    ctx.roundRect(x, height / 2, barWidth, barHeight, 1);
    ctx.fill();
  }
}

function drawGradientVisualizer(ctx, data, width, height, accent) {
  const barCount = Math.floor(width / 4);
  const barWidth = 2;
  const gap = 2;

  for (let i = 0; i < barCount; i++) {
    const dataIndex = Math.floor(i * data.length / barCount);
    const value = data[dataIndex];
    const barHeight = (value / 255) * height * 0.9;
    const x = i * (barWidth + gap);
    const y = (height - barHeight) / 2;

    const gradient = ctx.createLinearGradient(x, y, x, y + barHeight);
    gradient.addColorStop(0, accent);
    gradient.addColorStop(0.5, 'rgba(255,255,255,0.8)');
    gradient.addColorStop(1, accent);

    ctx.fillStyle = gradient;
    ctx.globalAlpha = 0.7;
    ctx.beginPath();
    ctx.roundRect(x, y, barWidth, barHeight, 1);
    ctx.fill();
  }
}

function cycleVisualizerTheme() {
  const idx = VISUALIZER_THEMES.indexOf(state.visualizerTheme);
  setVisualizer(VISUALIZER_THEMES[(idx + 1) % VISUALIZER_THEMES.length]);
  toast(`Visualizer: ${state.visualizerTheme}`, '');
}

function setVisualizer(style) {
  state.visualizerTheme = style;
  state.settings.visualizer = style;
  invoke('update_settings', { settings: state.settings });
  document.querySelectorAll('[data-viz]').forEach(b => b.setAttribute('aria-pressed', b.dataset.viz === style));
}

function togglePlayback() {
  if (!state.player.track) return;
  if (audio.paused) {
    audio.play();
  } else {
    audio.pause();
  }
}

function playPrevious() {
  if (audio.currentTime > 3 || (state.queueIndex <= 0 && queue.modes.repeat !== 'all')) {
    audio.currentTime = 0;
  } else {
    jumpTo(state.queueIndex > 0 ? state.queueIndex - 1 : state.queue.length - 1);
  }
}

function playNext() {
  const index = queue.nextIndex(false);
  if (index !== null) jumpTo(index);
}

function jumpTo(index) {
  const track = state.queue[index];
  if (!track) return;
  state.queueIndex = index;
  playLibraryTrack(track);
}

// A song has run to its end.
function advance() {
  cancelHandOver();
  if (listening.takeSleepAtEnd()) return;
  const index = queue.nextIndex(true);
  if (index !== null) jumpTo(index);
}

let handOverTimer = 0;

function cancelHandOver() {
  clearTimeout(handOverTimer);
  handOverTimer = 0;
}

// Near the end, gets the next song ready and starts it early for gapless or crossfade.
function planHandOver() {
  const { duration, currentTime, paused } = audio;
  const { crossfade, gapless } = engine.sound;
  const lead = crossfade || (gapless ? 0.12 : 0);
  if (!lead || paused || !(duration > 0) || listening.sleepingAtEnd()) return;
  const left = duration - currentTime;
  if (left > lead + 8) return;
  const index = queue.nextIndex(true);
  // Repeating one song restarts it in place.
  if (index === null || index === state.queueIndex) return;
  const next = state.queue[index];
  engine.preload(next.id, convertFileSrc(next.path));
  // Too close to the end already means the song is about to finish by itself.
  if (handOverTimer || left > lead + 1 || left < lead / 2 || duration < lead * 2) return;
  const from = audio;
  handOverTimer = setTimeout(() => {
    handOverTimer = 0;
    const at = queue.nextIndex(true);
    if (from !== audio || audio.paused || at === null) return;
    state.queueIndex = at;
    playLibraryTrack(state.queue[at], { overlap: crossfade, handOver: true });
  }, Math.max(0, left - lead) * 1000);
}

/** Restores a song part-way through without starting it. */
function loadTrack(track, position) {
  playLibraryTrack(track, { paused: true, position });
}

function playTrackFromList(tracks, track) {
  queue.set(tracks, track);
  playLibraryTrack(track);
}

async function playLibraryTrack(track, { paused = false, position = 0, handOver = false, overlap = 0 } = {}) {
  state.player.track = track;
  document.getElementById('player').classList.remove('hidden');

  document.getElementById('player-title').textContent = track.title || 'Unknown';
  document.getElementById('player-artist').textContent = track.artist || '';
  document.getElementById('player-album').textContent = track.album || '';
  updateMediaMetadata(track);

  const artwork = document.getElementById('player-artwork');
  const artworkSrc = getArtworkSrc(track.artwork_data);
  if (artworkSrc) {
    artwork.src = artworkSrc;
    artwork.style.display = 'block';
  } else {
    artwork.src = '';
    artwork.style.display = 'none';
  }

  try {
    const src = convertFileSrc(track.path);
    cancelHandOver();
    if (handOver) {
      audio = engine.handOver(track.id, src, overlap);
    } else {
      engine.cue(track.id, src);
      audio = engine.current();
    }
    listening.trackStarted(track, position);
    applySeekStyle();
    if (position) {
      audio.addEventListener('loadedmetadata', () => { audio.currentTime = position; }, { once: true });
    }
    if (!paused) {
      await audio.play();
      invoke('play_track', { id: track.id }).catch(() => {});
    }
  } catch (err) {
    console.error('Playback error:', err);
    toast('Failed to play track: ' + err.message, 'error');
  }

  highlightPlayingTrack(track.id);
}

function highlightPlayingTrack(id) {
  document.querySelectorAll('.track-row').forEach(row => {
    row.classList.toggle('playing', row.dataset.trackId === id);
  });
}

function updatePlayerProgress() {
  const current = state.player.currentTime;
  const duration = state.player.duration || 0;

  document.getElementById('player-time').textContent = formatTime(current);
  document.getElementById('player-duration').textContent = formatTime(duration);

  const percent = duration > 0 ? (current / duration) * 100 : 0;
  document.getElementById('player-seek').value = percent;
  waveform.setProgress(percent / 100);
}

// The sleep timer turns this down as it runs out.
let sleepFade = 1;

function applyVolume() {
  const { volume, muted } = state.player;
  engine.setVolume(muted ? 0 : volume * sleepFade);
  updateVolumeIcon();
}

function updateVolumeIcon() {
  const btn = document.getElementById('btn-volume');
  const { volume, muted } = state.player;
  btn.title = muted ? 'Unmute' : 'Mute';
  btn.setAttribute('aria-pressed', muted);
  if (muted || volume === 0) {
    btn.innerHTML = icon('mute');
  } else if (volume < 0.5) {
    btn.innerHTML = icon('volumeLow');
  } else {
    btn.innerHTML = icon('volume');
  }
}

function formatTime(secs) {
  const m = Math.floor(secs / 60);
  const s = Math.floor(secs % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function toggleSidebar() {
  document.getElementById('sidebar').classList.toggle('collapsed');
}

function showView(view, pushHistory = true) {
  const leaving = document.getElementById(`view-${state.currentView}`);
  if (leaving) state.scrollPositions[state.currentView] = leaving.scrollTop;

  if (pushHistory && state.currentView !== view) {
    state.navHistory.push({ view: state.currentView, context: state.currentDetailContext });
  }
  state.currentView = view;
  clearSelection();

  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));

  document.getElementById(`view-${view}`).classList.add('active');
  document.querySelector(`.nav-item[data-view="${view}"]`)?.classList.add('active');

  if (view === 'library') renderLibrary();
  if (view === 'albums') renderAlbums();
  if (view === 'artists') renderArtists();
  if (view === 'genres') renderGenres();
  if (view === 'settings') renderSettings();
  if (view === 'stats') pages.renderStats();
  if (view === 'sync') pages.renderSync();
  if (view === 'lib-smart' && !pushHistory) listening.renderSmart();
  if (pushHistory) document.getElementById(`view-${view}`).scrollTop = 0;
}

function goBack() {
  if (state.navHistory.length === 0) return;
  const prev = state.navHistory.pop();
  state.currentDetailContext = prev.context;
  showView(prev.view, false);
  document.getElementById(`view-${prev.view}`).scrollTop = state.scrollPositions[prev.view] || 0;
}

async function loadLibrary() {
  try {
    console.log('Loading library...');
    const [tracks, albums, artists] = await Promise.all([
      invoke('get_all_tracks'),
      invoke('get_albums'),
      invoke('get_artists'),
    ]);
    console.log('Library loaded:', { trackCount: tracks.length, albumCount: albums.length, artistCount: artists.length });
    state.library = { tracks, albums, artists };
    await refreshLibraryView();
  } catch (err) {
    console.error('Failed to load library:', err);
  }
}

function renderLibrary() {
  console.log('renderLibrary called, tracks:', state.library.tracks?.length, 'library_paths:', state.settings?.library_paths);
  const content = document.getElementById('library-content');

  if (!state.settings.library_paths.length) {
    content.innerHTML = `
      <div class="library-setup">
        <div class="empty-icon">${icon('music')}</div>
        <h3>Set Up Your Library</h3>
        <p>Choose a folder containing your music files to get started.</p>
        <button class="btn primary" id="btn-setup-library">Choose Folder</button>
      </div>`;
    document.getElementById('btn-setup-library').addEventListener('click', async () => {
      await addLibraryFolder();
    });
    return;
  }

  if (!state.library.tracks.length) {
    content.innerHTML = `
      <div class="library-setup">
        <div class="empty-icon">${icon('folder')}</div>
        <h3>No Music Found</h3>
        <p>No music files were found in your library folders.</p>
        <button class="btn" id="btn-rescan">Scan Again</button>
      </div>`;
    document.getElementById('btn-rescan').addEventListener('click', async () => {
      await scanLibrary();
    });
    return;
  }

  content.innerHTML = '<div id="library-tracks"></div>';
  const tracks = filteredSongs();
  mountTracks(content.firstElementChild, tracks, { key: 'songs', kind: 'songs', showAlbum: true });
}

function mountTracks(el, tracks, options) {
  mountTrackTable(el, tracks, {
    ...options,
    selected: state.selectedTracks,
    row: renderTrackRow,
    onPlay: (track, ordered) => playTracks(ordered, track),
  });
}

function playTracks(tracks, track = tracks[0]) {
  if (!track) return;
  playTrackFromList(tracks, track);
}

function renderTrackRow(track, num, showAlbum = true) {
  const isPlaying = state.player.track?.id === track.id;
  return `
    <div class="track-row ${isPlaying ? 'playing' : ''}" data-track-id="${escapeHtml(track.id)}">
      <div class="track-select">
        <input type="checkbox" class="track-checkbox" />
      </div>
      <div class="track-num">${num}</div>
      <div class="track-title"><span class="tt-text">${escapeHtml(track.title || 'Unknown')}</span>${listening.marksHtml(track.id)}</div>
      <div class="track-artist">${escapeHtml(track.artist || '')}</div>
      ${showAlbum ? `<div class="track-album">${escapeHtml(track.album || '')}</div>` : ''}
      <div class="track-genre">${escapeHtml(track.genre || '')}</div>
      <div class="track-year">${track.year || ''}</div>
      <div class="track-track_number">${track.track_number || ''}</div>
      <div class="track-bitrate">${track.bitrate ? `${track.bitrate} kbps` : ''}</div>
      <div class="track-format">${escapeHtml(track.format || '')}</div>
      <div class="track-duration">${formatTime(track.duration_secs || 0)}</div>
    </div>`;
}

function clearSelection() {
  state.selectedTracks.clear();
  document.querySelectorAll('.track-table').forEach(table => table.repaintSelection?.());
}

function getArtworkSrc(artworkData) {
  if (!artworkData) return '';
  if (artworkData.startsWith('data:')) return artworkData;
  return `data:image/jpeg;base64,${artworkData}`;
}

const ALBUM_VIEWS = [['cards', 'Cards'], ['vinyl', 'Vinyl'], ['shelf', 'Shelf'], ['display', 'Display'], ['crate', 'Crate']];

// In the vinyl view, the record of the album being played stays out of its sleeve.
function markPlayingRecord() {
  const playing = (state.player.track?.album || '').toLowerCase().trim();
  document.querySelectorAll('.lp-card, .crate-item').forEach(card => {
    card.classList.toggle('now', !!playing && card.dataset.album.toLowerCase().trim() === playing);
  });
}

// A sleeve with its record peeking out. The record's centre label repeats the cover art.
function recordSleeve(artwork, cover) {
  return `<div class="lp-stage">
    <div class="lp-disc" aria-hidden="true"><div class="lp-spin"><div class="lp-label">${artwork ? `<img src="${artwork}" alt="" loading="lazy" />` : ''}</div></div></div>
    <div class="lp-sleeve">${cover}</div>
  </div>`;
}

// Shared by the switch on the Albums page and the choices in Settings.
function markAlbumView() {
  const current = state.settings.album_view || 'cards';
  document.querySelectorAll('[data-album-view]').forEach(b => b.setAttribute('aria-pressed', b.dataset.albumView === current));
}

function setAlbumView(view) {
  state.settings.album_view = view;
  invoke('update_settings', { settings: state.settings });
  markAlbumView();
  renderAlbums();
}

// The record at the front of the crate, kept while moving around the app.
let crateFront = 0;

// Set while the crate is drawn; a step of 0 opens the front record.
let crateKey = null;

// Listens on the whole window so the arrows work without clicking the crate first.
document.addEventListener('keydown', e => {
  if (state.currentView !== 'albums' || state.settings.album_view !== 'crate' || !crateKey) return;
  if (e.metaKey || e.ctrlKey || e.altKey || e.target.closest?.('input, select, textarea, .modal-overlay, #drawer')) return;
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1, Enter: 0 }[e.key];
  if (step === undefined || (!step && e.target.closest?.('button'))) return;
  e.preventDefault();
  crateKey(step);
});

function setupCrate(content) {
  const crate = content.querySelector('.crate');
  const items = [...crate.querySelectorAll('.crate-item')];
  const label = content.querySelector('.crate-label');
  const show = index => {
    crateFront = Math.max(0, Math.min(items.length - 1, index));
    items.forEach((item, i) => {
      // Cover flow: the front record faces you, the rest lean away on either side.
      const offset = i - crateFront;
      item.classList.toggle('far', Math.abs(offset) > 5);
      item.classList.toggle('front', !offset);
      item.style.setProperty('--o', offset);
      item.style.setProperty('--sign', Math.sign(offset));
      item.style.zIndex = 100 - Math.abs(offset);
    });
    label.querySelector('.title').textContent = items[crateFront].dataset.album;
    label.querySelector('.sub').textContent = `${items[crateFront].dataset.sub} · ${crateFront + 1} of ${items.length}`;
  };
  const open = () => openLibAlbum(items[crateFront].dataset.album, items[crateFront].dataset.artist);

  // A click brings a record forward; a click on the front one opens it.
  items.forEach((item, i) => item.addEventListener('click', () => (i === crateFront ? open() : show(i))));
  content.querySelectorAll('[data-flip]').forEach(btn => {
    btn.addEventListener('click', () => show(crateFront + Number(btn.dataset.flip)));
  });
  let last = 0;
  crate.addEventListener('wheel', e => {
    e.preventDefault();
    const delta = Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    if (Math.abs(delta) < 4 || e.timeStamp - last < 110) return;
    last = e.timeStamp;
    show(crateFront + Math.sign(delta));
  }, { passive: false });
  crateKey = step => (step ? show(crateFront + step) : open());
  show(crateFront);
}

function albumQuery() {
  return document.getElementById('album-search').value.trim().toLowerCase();
}

// Library albums merged by name, filtered by the Albums search box.
function matchingAlbums() {
  const albumsByName = new Map();
  state.library.albums.forEach(album => {
    const key = (album.name || '').toLowerCase().trim();
    if (albumsByName.has(key)) {
      const existing = albumsByName.get(key);
      existing.track_count += album.track_count || 0;
      if (!existing.artwork_data && album.artwork_data) {
        existing.artwork_data = album.artwork_data;
      }
      if (album.artist && !existing.artists.includes(album.artist)) {
        existing.artists.push(album.artist);
      }
    } else {
      albumsByName.set(key, {
        name: album.name,
        artists: album.artist ? [album.artist] : [],
        track_count: album.track_count || 0,
        artwork_data: album.artwork_data,
        year: album.year
      });
    }
  });

  const groupedAlbums = Array.from(albumsByName.values()).sort((a, b) =>
    (a.name || '').localeCompare(b.name || '')
  );
  const query = albumQuery();
  if (!query) return groupedAlbums;
  return groupedAlbums.filter(album =>
    [album.name, ...album.artists].some(text => (text || '').toLowerCase().includes(query)));
}

function renderAlbums() {
  const content = document.getElementById('albums-content');
  markAlbumView();

  if (!state.library.albums.length) {
    content.innerHTML = `<div class="empty"><div class="empty-icon">${icon('disc')}</div>No albums in library</div>`;
    return;
  }

  const groupedAlbums = matchingAlbums();
  if (!groupedAlbums.length) {
    content.className = 'albums-grid';
    content.innerHTML = `<div class="empty"><div class="empty-icon">${icon('search')}</div>No albums match your search</div>`;
    crateKey = null;
    return;
  }

  const slice = pageSlice(groupedAlbums, 'albums');
  const vinyl = state.settings.album_view === 'vinyl';
  const shelf = state.settings.album_view === 'shelf';
  content.classList.toggle('lp-grid', vinyl);
  content.classList.toggle('shelf-grid', shelf);
  const display = state.settings.album_view === 'display';
  const crate = state.settings.album_view === 'crate';
  content.classList.toggle('display-grid', display);
  content.classList.toggle('crate-view', crate);
  let html = '';
  slice.items.forEach((album, i) => {
    const artwork = getArtworkSrc(album.artwork_data);
    const cover = artwork ? `<img src="${artwork}" alt="" loading="lazy" />` : `<div class="album-placeholder">${icon('disc')}</div>`;
    const art = vinyl ? recordSleeve(artwork, cover) : cover;
    const artistDisplay = album.artists.length > 1 ? 'Various Artists' : (album.artists[0] || 'Unknown');
    if (shelf) {
      // Spine out on the shelf; hovering pulls the sleeve out to show its cover.
      html += `
        <div class="album-card spine" data-album="${escapeHtml(album.name)}" data-artist="" style="--h: ${206 + (i * 7) % 22}px">
          <div class="spine-body">
            ${artwork ? `<img src="${artwork}" alt="" loading="lazy" />` : ''}
            <span class="spine-title">${escapeHtml(album.name)}</span>
          </div>
          <div class="spine-pull lp-card" data-album="${escapeHtml(album.name)}">
            ${recordSleeve(artwork, cover)}
            <div class="spine-caption">
              <div class="title">${escapeHtml(album.name)}</div>
              <div class="sub">${escapeHtml(artistDisplay)} · ${album.track_count} songs</div>
            </div>
          </div>
        </div>`;
      return;
    }
    if (display) {
      // Sleeve facing out on a glass ledge; hovering slides its record out.
      html += `
        <div class="album-card display-item" data-album="${escapeHtml(album.name)}" data-artist="">
          <div class="lp-card" data-album="${escapeHtml(album.name)}">${recordSleeve(artwork, cover)}</div>
          <div class="info">
            <div class="title">${escapeHtml(album.name)}</div>
            <div class="sub">${escapeHtml(artistDisplay)} · ${album.track_count} songs</div>
          </div>
        </div>`;
      return;
    }
    if (crate) {
      html += `
        <div class="album-card crate-item" data-album="${escapeHtml(album.name)}" data-artist="" data-sub="${escapeHtml(artistDisplay)} · ${album.track_count} songs">
          ${cover}
        </div>`;
      return;
    }
    html += `
      <div class="album-card${vinyl ? ' lp-card' : ''}" data-album="${escapeHtml(album.name)}" data-artist="">
        ${art}
        <div class="info">
          <div class="title">${escapeHtml(album.name)}</div>
          <div class="sub">${escapeHtml(artistDisplay)} · ${album.track_count} songs</div>
        </div>
      </div>`;
  });

  if (crate) {
    html = `
      <div class="crate" aria-label="Record crate: use the arrow keys or scroll to flip">
        ${html}
      </div>
      <div class="crate-bar">
        <button class="btn" data-flip="-1" aria-label="Previous record">‹</button>
        <div class="crate-label"><div class="title"></div><div class="sub"></div></div>
        <button class="btn" data-flip="1" aria-label="Next record">›</button>
      </div>`;
  }

  content.innerHTML = html + pagerHtml(slice);
  bindPager(content, 'albums', renderAlbums);
  markPlayingRecord();

  // Keep a pulled-out sleeve inside the page at both ends of a shelf.
  content.querySelectorAll('.spine').forEach(spine => {
    spine.addEventListener('mouseenter', () => {
      const pull = spine.querySelector('.spine-pull');
      const page = content.getBoundingClientRect();
      const at = spine.getBoundingClientRect();
      const left = Math.max(page.left, Math.min(at.left + at.width / 2 - 100, page.right - pull.offsetWidth));
      pull.style.left = `${left - at.left}px`;
    });
  });

  if (crate) return setupCrate(content);

  content.querySelectorAll('.album-card').forEach(card => {
    card.addEventListener('click', () => {
      openLibAlbum(card.dataset.album, card.dataset.artist);
    });
  });
}

async function openLibAlbum(album, artist, refresh = false) {
  if (!refresh) showView('lib-album');
  state.currentDetailContext = { type: 'album', album, artist };
  const content = document.getElementById('lib-album-content');
  if (!refresh) content.innerHTML = '<div class="loading"><div class="spinner"></div></div>';

  try {
    const tracks = await invoke('get_album_tracks', { album, artist: artist || '' });

    const albumData = state.library.albums.find(a =>
      a.name?.toLowerCase() === album?.toLowerCase()
    );
    const artwork = getArtworkSrc(albumData?.artwork_data || tracks[0]?.artwork_data);

    const artists = [...new Set(tracks.map(t => t.artist).filter(Boolean))];
    const artistDisplay = artists.length > 1 ? 'Various Artists' : (artists[0] || 'Unknown');
    const year = albumData?.year || tracks.find(t => t.year)?.year;

    let cover = artwork ? `<img class="detail-cover" src="${artwork}" alt="" />` : `<div class="detail-cover album-placeholder">${icon('disc')}</div>`;
    if (state.settings.album_view === 'vinyl') {
      cover = `<div class="lp-card lp-detail" data-album="${escapeHtml(album)}">${recordSleeve(artwork, cover)}</div>`;
    }

    let html = `
      <div class="detail-header">
        ${cover}
        <div class="detail-info">
          <div class="type">Album</div>
          <h1>${escapeHtml(album)}</h1>
          <div class="meta">${escapeHtml(artistDisplay)} · ${tracks.length} songs${year ? ` · ${year}` : ''}</div>
          <div class="detail-actions">
            ${playButtons()}
          </div>
        </div>
      </div>
      <div class="detail-tracks"></div>`;

    content.innerHTML = html;

    bindPlayButtons(content, 'album', tracks);
    markPlayingRecord();

    mountTracks(content.querySelector('.detail-tracks'), tracks, { key: `album:${album}`, kind: 'album', showAlbum: false });
  } catch (err) {
    content.innerHTML = `<div class="empty">Failed to load album: ${err}</div>`;
  }
}

function renderArtists() {
  const content = document.getElementById('artists-content');

  if (!state.library.artists.length) {
    content.innerHTML = `<div class="empty"><div class="empty-icon">${icon('user')}</div>No artists in library</div>`;
    return;
  }

  const slice = pageSlice(state.library.artists, 'artists');
  let html = '';
  slice.items.forEach(artist => {
    const initial = (artist.name || '?').charAt(0).toUpperCase();
    html += `
      <div class="artist-card" data-artist="${escapeHtml(artist.name)}">
        <div class="artist-silhouette" data-artist-name="${escapeHtml(artist.name)}">${escapeHtml(initial)}</div>
        <div class="info">
          <div class="title">${escapeHtml(artist.name)}</div>
          <div class="sub">${artist.track_count} songs</div>
        </div>
      </div>`;
  });

  content.innerHTML = html + pagerHtml(slice);
  bindPager(content, 'artists', renderArtists);

  content.querySelectorAll('.artist-card').forEach(card => {
    card.addEventListener('click', () => {
      openLibArtist(card.dataset.artist);
    });
  });

  loadArtistImages();
}

async function loadArtistImages() {
  const silhouettes = document.querySelectorAll('.artist-silhouette[data-artist-name]');
  for (const el of silhouettes) {
    const artistName = el.dataset.artistName;
    // Stop looking up cards that have been paged or navigated away.
    if (!artistName || !el.isConnected) continue;

    try {
      const imgUrl = await fetchArtistImage(artistName);
      if (imgUrl) {
        const img = document.createElement('img');
        img.src = imgUrl;
        img.alt = '';
        img.loading = 'lazy';
        img.onload = () => el.replaceWith(img);
      }
    } catch (e) {
      // Keep silhouette on error
    }
  }
}

const artistImages = new Map();

async function fetchArtistImage(artistName) {
  if (!artistImages.has(artistName)) {
    // A failed lookup is not remembered, so it is tried again next time.
    artistImages.set(artistName, await invoke('artist_image', { name: artistName }));
  }
  return artistImages.get(artistName);
}

async function openLibArtist(artist, refresh = false) {
  if (!refresh) showView('lib-artist');
  state.currentDetailContext = { type: 'artist', artist };
  const content = document.getElementById('lib-artist-content');
  if (!refresh) content.innerHTML = '<div class="loading"><div class="spinner"></div></div>';

  try {
    const tracks = await invoke('get_artist_tracks', { artist });
    const albums = [...new Set(tracks.map(t => t.album).filter(Boolean))];

    let html = `
      <div class="detail-header">
        <div class="artist-avatar">${escapeHtml(artist.charAt(0).toUpperCase())}</div>
        <div class="detail-info">
          <div class="type">Artist</div>
          <h1>${escapeHtml(artist)}</h1>
          <div class="meta">${tracks.length} songs · ${albums.length} albums</div>
          <div class="detail-actions">
            ${playButtons()}
          </div>
        </div>
      </div>
      <div class="detail-tracks"></div>`;

    content.innerHTML = html;

    bindPlayButtons(content, 'artist', tracks);

    mountTracks(content.querySelector('.detail-tracks'), tracks, { key: `artist:${artist}`, kind: 'artist', showAlbum: true });
  } catch (err) {
    content.innerHTML = `<div class="empty">Failed to load artist: ${err}</div>`;
  }
}

// True when `path` is `folder` or somewhere inside it.
function isInside(path, folder) {
  const base = folder.replace(/[\\/]+$/, '');
  return path === folder || path === base || path.startsWith(`${base}/`) || path.startsWith(`${base}\\`);
}

async function addLibraryFolder() {
  const path = await invoke('pick_folder');
  if (!path) return;
  const covering = state.settings.library_paths.find(folder => isInside(path, folder));
  if (covering) {
    toast(`Already included in ${covering}`, 'ok');
    return;
  }
  const mode = await chooseImportMode(path);
  if (!mode) return;
  const folder = mode === 'copy' ? await copyIntoLibrary(path) : path;
  if (!folder) return;
  if (!state.settings.library_paths.some(known => isInside(folder, known))) {
    state.settings.library_paths.push(folder);
    await invoke('update_settings', { settings: state.settings });
  }
  startLibraryWatcher();
  // Not awaited: a large or network folder is read while the app stays usable.
  scanLibrary();
}

// Resolves to 'place', 'copy' or null if the dialog is dismissed.
function chooseImportMode(path) {
  return new Promise(resolve => {
    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.innerHTML = `
      <div class="modal glass">
        <div class="modal-header">
          <h2>Add Music Folder</h2>
          <button class="icon-btn" data-mode="" aria-label="Close">${icon('close')}</button>
        </div>
        <div class="modal-body">
          <p class="path-display">${escapeHtml(path)}</p>
          <p><strong>Open in Place</strong> plays the songs from this folder.</p>
          <p><strong>Copy to Library</strong> copies them into ${escapeHtml(state.musicPath)} and leaves the originals.</p>
        </div>
        <div class="modal-footer">
          <button class="btn" data-mode="copy">Copy to Library</button>
          <button class="btn primary" data-mode="place">Open in Place</button>
        </div>
      </div>`;
    document.body.appendChild(modal);
    const close = mode => { modal.remove(); resolve(mode || null); };
    modal.querySelectorAll('[data-mode]').forEach(button =>
      button.addEventListener('click', () => close(button.dataset.mode)));
    modal.addEventListener('click', e => { if (e.target === modal) close(); });
  });
}

// Returns the folder the songs were copied under, or null if nothing was copied.
async function copyIntoLibrary(path) {
  const note = document.createElement('div');
  note.className = 'toast';
  note.textContent = 'Looking for songs…';
  document.getElementById('toasts').appendChild(note);
  const stop = await window.__TAURI__.event.listen('copy-progress', ({ payload: [done, total] }) => {
    note.textContent = `Copying songs: ${done} of ${total}`;
  });
  try {
    const result = await invoke('copy_into_library', { folder: path });
    const failed = result.failed ? `, ${result.failed} failed` : '';
    toast(`Copied ${result.copied} songs, ${result.skipped} already there${failed}`, result.failed ? 'error' : 'ok');
    return result.copied || result.skipped ? result.folder : null;
  } catch (err) {
    toast(`Copy failed: ${err}`, 'error');
    return null;
  } finally {
    stop();
    note.remove();
  }
}

// Takes a folder out of the library; its files stay on disk.
async function removeLibraryFolder(path) {
  // A scan still running over this folder would add its songs back.
  await invoke('cancel_scan');
  await librarySync;
  state.settings.library_paths = state.settings.library_paths.filter(p => p !== path);
  await invoke('update_settings', { settings: state.settings });
  await loadLibrary();
}

// Scans every library folder; true if any track was added, changed or removed.
async function scanFolders() {
  let changed = false;
  for (const folder of [...state.settings.library_paths]) {
    const scan = await invoke('import_folder', { folder });
    changed ||= Boolean(scan.added_tracks || scan.updated_tracks || scan.removed_tracks);
  }
  return changed;
}

async function scanLibrary() {
  if (!state.settings.library_paths.length) return;

  const content = document.getElementById('library-content');
  // Songs already listed stay on screen while the folders are read.
  if (state.library.tracks.length) toast('Scanning in the background…');
  else content.innerHTML = '<div class="loading"><div class="spinner"></div><span style="margin-left: 12px">Scanning library...</span></div>';

  const ok = await syncLibrary();
  if (!state.library.tracks.length) renderLibrary();
  if (ok) toast('Library scan complete', 'ok');
}

function renderSettings() {
  const content = document.getElementById('settings-content');
  const cfg = state.settings;
  const themes = Object.entries(THEMES).map(([id, [name, preview]]) => `
    <button class="theme" data-theme="${id}" aria-pressed="${cfg.theme === id}">
      <span class="sw" style="background: ${preview}"></span>
      <span class="lb">${name}</span>
    </button>`).join('');
  const visualizers = VISUALIZER_THEMES.map(id => `
    <button class="viz-option" data-viz="${id}" aria-pressed="${state.visualizerTheme === id}">
      <canvas></canvas>
      <span class="lb">${id.charAt(0).toUpperCase() + id.slice(1)}</span>
    </button>`).join('');
  const albumViews = ALBUM_VIEWS.map(([value, label]) => `
    <button class="viz-option" data-album-view="${value}" aria-pressed="${(cfg.album_view || 'cards') === value}">
      <span class="av-preview av-${value}" aria-hidden="true"><i></i><i></i><i></i></span>
      <span class="lb">${label}</span>
    </button>`).join('');
  const playheads = SEEK_STYLES.map(([value, label]) => `
    <button class="viz-option" data-seek="${value}" aria-pressed="${(cfg.seek_style || 'waveform') === value}">
      <canvas></canvas>
      <span class="lb">${label}</span>
    </button>`).join('');
  const toggle = (id, key, title, hint) => `
    <div class="srow">
      <div><div>${title}</div><small>${hint}</small></div>
      <input type="checkbox" class="switch" id="${id}" data-setting="${key}" ${cfg[key] ? 'checked' : ''} />
    </div>`;

  content.innerHTML = `
    <div class="settings-layout">
      <nav class="settings-menu" aria-label="Settings sections">
        ${SETTINGS_SECTIONS.map(([id, glyph, name]) => `
          <button class="nav-item" data-section="${id}">${icon(glyph)} ${name}</button>`).join('')}
      </nav>
      <div class="settings-panel">
        <section class="card" data-panel="updates">
          <h3>Updates</h3>
          <div class="srow">
            <div><div>Spindle <span id="app-version"></span></div><small id="update-status">New versions come from GitHub</small></div>
            <button class="btn" id="btn-check-update">Check for Updates</button>
          </div>
        </section>
        <section class="card" data-panel="appearance">
          <h3>Appearance</h3>
          <div class="themes">${themes}</div>
        </section>
        <section class="card" data-panel="appearance">
          <h3>Album View</h3>
          <div class="viz-options">${albumViews}</div>
        </section>
        <section class="card" data-panel="visualizer">
          <h3>Audio Visualizer</h3>
          <div class="viz-options">${visualizers}</div>
        </section>
        <section class="card" data-panel="playhead">
          <h3>Playhead Visualizers</h3>
          <div class="viz-options">${playheads}</div>
        </section>
        <section class="card" data-panel="library">
          <h3>Music Library</h3>
          <div class="srow">
            <div><div>Library Locations</div><small>Folders containing your music files</small></div>
            <button class="btn" id="add-library">Add Folder</button>
          </div>
          <div id="library-folders"></div>
          <div class="srow"><div><div>Music Folder</div><small>Where "Copy to Library" puts songs</small></div></div>
          <div class="path-row">
            <div class="path-display" id="music-path-display">${escapeHtml(state.musicPath)}</div>
            <button class="btn" id="pick-folder">Change</button>
          </div>
          <div class="srow">
            <div><div>Rescan Library</div><small>Scan for new music files</small></div>
            <button class="btn" id="btn-rescan-library">Scan</button>
          </div>
        </section>
        <section class="card" data-panel="sound" id="sound-panel"></section>
        <section class="card" data-panel="lastfm" id="lastfm-panel"></section>
        <section class="card" data-panel="system">
          <h3>System</h3>
          ${toggle('tray-mode', 'tray_mode', 'Menu Bar Mode', 'Keep running in menu bar when closed')}
        </section>
      </div>
    </div>`;

  const showSection = id => {
    state.settingsSection = id;
    content.querySelectorAll('[data-section]').forEach(b => b.classList.toggle('active', b.dataset.section === id));
    content.querySelectorAll('[data-panel]').forEach(p => p.classList.toggle('hidden', p.dataset.panel !== id));
  };
  content.querySelectorAll('[data-section]').forEach(btn => {
    btn.addEventListener('click', () => showSection(btn.dataset.section));
  });
  showSection(state.settingsSection);
  invoke('app_version').then(v => { content.querySelector('#app-version').textContent = v || ''; });
  content.querySelector('#btn-check-update').addEventListener('click', async () => {
    const status = content.querySelector('#update-status');
    status.textContent = 'Checking…';
    try {
      const version = await invoke('check_update');
      status.textContent = version ? `Version ${version} is available` : 'You have the latest version';
      if (version) await offerUpdate(version);
    } catch (err) {
      status.textContent = `Could not check: ${err}`;
    }
  });
  listening.renderSoundSettings(content.querySelector('#sound-panel'));
  listening.renderLastfm(content.querySelector('#lastfm-panel'));

  content.querySelectorAll('.theme').forEach(btn => {
    btn.addEventListener('click', () => setTheme(btn.dataset.theme));
  });
  content.querySelectorAll('[data-viz]').forEach(btn => {
    btn.addEventListener('click', () => setVisualizer(btn.dataset.viz));
  });
  content.querySelectorAll('[data-album-view]').forEach(btn => {
    btn.addEventListener('click', () => setAlbumView(btn.dataset.albumView));
  });
  content.querySelectorAll('[data-seek]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.settings.seek_style = btn.dataset.seek;
      content.querySelectorAll('[data-seek]').forEach(b => b.setAttribute('aria-pressed', b === btn));
      invoke('update_settings', { settings: state.settings });
      applySeekStyle();
    });
  });
  content.querySelectorAll('[data-setting]').forEach(input => {
    input.addEventListener('change', () => {
      state.settings[input.dataset.setting] = input.checked;
      invoke('update_settings', { settings: state.settings });
    });
  });

  const renderFolders = () => {
    const list = content.querySelector('#library-folders');
    list.innerHTML = state.settings.library_paths.map((path, i) => `
      <div class="path-row">
        <div class="path-display" title="${escapeHtml(path)}">${escapeHtml(path)}</div>
        <button class="btn" data-remove-folder="${i}" title="Removes its songs from the library and playlists. Files stay on disk.">Remove</button>
      </div>`).join('') || '<div class="path-row"><div class="path-display">Not set</div></div>';
    list.querySelectorAll('[data-remove-folder]').forEach(btn => {
      btn.addEventListener('click', async () => {
        // The first click only arms the button.
        if (!btn.dataset.armed) {
          btn.dataset.armed = 'yes';
          btn.textContent = 'Confirm remove';
          setTimeout(() => { delete btn.dataset.armed; btn.textContent = 'Remove'; }, 4000);
          return;
        }
        await removeLibraryFolder(state.settings.library_paths[btn.dataset.removeFolder]);
        renderFolders();
      });
    });
  };
  renderFolders();
  content.querySelector('#add-library').addEventListener('click', async () => {
    await addLibraryFolder();
    renderFolders();
  });

  content.querySelector('#btn-rescan-library').addEventListener('click', async () => {
    if (state.settings.library_paths.length) {
      await scanLibrary();
    } else {
      toast('Set a library location first', 'error');
    }
  });

  content.querySelector('#pick-folder').addEventListener('click', async () => {
    const path = await invoke('pick_folder');
    if (path) {
      state.settings.download_path = path;
      await invoke('update_settings', { settings: state.settings });
      content.querySelector('#music-path-display').textContent = path;
      toast('Used from the next time Spindle starts');
    }
  });

  cancelAnimationFrame(previewId);
  previewVisualizers();
}

// Animates the visualizer choices: live audio while playing, a synthetic signal otherwise.
function previewVisualizers(time = 0) {
  if (state.currentView !== 'settings') return;

  let data;
  const analyser = engine.getAnalyser();
  if (analyser && !audio.paused) {
    data = new Uint8Array(analyser.frequencyBinCount);
    analyser.getByteFrequencyData(data);
  } else {
    data = Uint8Array.from({ length: 32 }, (_, i) =>
      (0.55 + 0.45 * Math.sin(time / 260 + i * 0.7) * Math.cos(time / 710 + i * 0.23)) * (230 - i * 4));
  }

  const accent = accentColor();
  document.querySelectorAll('[data-seek]').forEach(btn => {
    drawPreview(btn.dataset.seek, btn.querySelector('canvas'), time);
  });
  document.querySelectorAll('[data-viz]').forEach(btn => {
    const canvas = btn.querySelector('canvas');
    if (!canvas.clientWidth) return;
    canvas.width = canvas.clientWidth;
    canvas.height = canvas.clientHeight;
    renderVisualizer(btn.dataset.viz, canvas.getContext('2d'), data, canvas.width, canvas.height, accent);
  });

  previewId = requestAnimationFrame(previewVisualizers);
}

async function setTheme(theme) {
  Object.keys(THEMES).forEach(id => document.body.classList.remove(`theme-${id}`));
  document.body.classList.add(`theme-${theme}`);
  document.querySelectorAll('.theme').forEach(b => b.setAttribute('aria-pressed', b.dataset.theme === theme));

  state.settings.theme = theme;
  await invoke('update_settings', { settings: state.settings });
}

function toast(message, type = '') {
  const container = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);

  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 350);
  }, 3000);
}

function escapeHtml(str) {
  if (!str) return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ============================================================================
// Bulk Edit Modal
// ============================================================================

const EDIT_FIELDS = {
  title: 'Title',
  artist: 'Artist',
  album_artist: 'Album Artist',
  album: 'Album',
  genre: 'Genre',
  year: 'Year',
  track_number: 'Track #',
  disc_number: 'Disc #',
};
const NUMBER_FIELDS = new Set(['year', 'track_number', 'disc_number']);
// Kept only inside the song file.
const EXTRA_FIELDS = {
  composer: 'Composer',
  lyricist: 'Lyricist',
  conductor: 'Conductor',
  label: 'Label',
  copyright: 'Copyright',
  bpm: 'BPM',
  grouping: 'Grouping',
  comment: 'Comment',
  lyrics: 'Lyrics',
};
const LONG_FIELDS = new Set(['comment', 'lyrics']);
const MAX_COVER_SIDE = 1400;

function coverHtml(src, label = '') {
  return src
    ? `<img class="edit-cover" src="${escapeHtml(src)}" alt="${escapeHtml(label)}" />`
    : `<div class="edit-cover empty-cover">${icon('music')}</div>`;
}

/** Reads a picked image as a JPEG or PNG data URL, shrinking large ones. */
async function readCover(file) {
  const url = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Could not read the image'));
    reader.readAsDataURL(file);
  });
  const image = new Image();
  image.src = url;
  await image.decode();
  const scale = Math.min(1, MAX_COVER_SIDE / Math.max(image.width, image.height));
  if (scale === 1 && /^data:image\/(jpeg|png);/.test(url) && file.size <= 2e6) return url;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(image.width * scale);
  canvas.height = Math.round(image.height * scale);
  canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.9);
}

/** The value every song agrees on, or an empty one marked as mixed. */
function shared(values) {
  const set = new Set(values.map(v => String(v || '')));
  return set.size > 1 ? { value: '', mixed: true } : { value: [...set][0], mixed: false };
}

async function openBulkEditModal() {
  const tracks = state.library.tracks.filter(t => state.selectedTracks.has(t.id));
  const count = tracks.length;
  if (count === 0) return;
  const ids = tracks.map(t => t.id);

  let files = null;
  let readError = '';
  try {
    files = await invoke('read_tags', { ids });
  } catch (err) {
    readError = String(err);
  }

  const current = {};
  for (const name of Object.keys(EDIT_FIELDS)) current[name] = shared(tracks.map(t => t[name]));
  for (const name of Object.keys(EXTRA_FIELDS)) current[name] = shared((files || []).map(f => f.extra[name]));

  const field = (name, label) => {
    const { value, mixed } = current[name];
    // A title, track number or lyrics belong to one song only.
    const locked = (count > 1 && ['title', 'track_number', 'lyrics'].includes(name))
      || (name in EXTRA_FIELDS && !files);
    const attrs = `id="edit-${name}" data-field="${name}" placeholder="${mixed ? 'Multiple values' : ''}" ${locked ? 'disabled' : ''}`;
    return `
      <div class="form-group">
        <label for="edit-${name}">${label}</label>
        ${LONG_FIELDS.has(name)
          ? `<textarea ${attrs} rows="${name === 'lyrics' ? 14 : 3}">\n${escapeHtml(value)}</textarea>`
          : `<input type="${NUMBER_FIELDS.has(name) || name === 'bpm' ? 'number' : 'text'}" ${attrs} value="${escapeHtml(value)}" />`}
      </div>`;
  };
  const main = name => field(name, EDIT_FIELDS[name]);
  const extra = name => field(name, EXTRA_FIELDS[name]);

  const allTags = !files ? `<div class="empty">${escapeHtml(readError)}</div>`
    : count > 1 ? '<div class="empty">Select one song to see every tag in its file</div>'
    : !files[0].all.length ? '<div class="empty">This file has no tags</div>'
    : `<table class="all-tags">${files[0].all.map(t => `
        <tr><th>${escapeHtml(t.name)}<small>${escapeHtml(t.key)}</small></th><td>${escapeHtml(t.value)}</td></tr>`).join('')}</table>`;

  const covers = [...new Set(tracks.map(t => getArtworkSrc(t.artwork_data)))];
  const coverNote = covers.length > 1 ? `${covers.length} different covers` : covers[0] ? '' : 'No cover';

  const modal = document.createElement('div');
  modal.id = 'bulk-edit-modal';
  modal.className = 'modal-overlay';
  modal.innerHTML = `
    <div class="modal glass wide">
      <div class="modal-header">
        <h2>Edit ${count} Track${count > 1 ? 's' : ''}</h2>
        <button class="icon-btn modal-close" aria-label="Close">${icon('close')}</button>
      </div>
      <div class="edit-tabs" role="tablist">
        ${['Details', 'More', 'Lyrics', 'All Tags'].map((name, i) =>
          `<button class="btn small" role="tab" data-tab="${i}" aria-selected="${i === 0}">${name}</button>`).join('')}
      </div>
      <div class="edit-layout">
        <div class="edit-art">
          <div class="cover-stack">${covers.slice(0, 3).map(src => coverHtml(src, 'Album art')).join('')}</div>
          <small>${coverNote}</small>
          <button class="btn small" data-upload>Upload Artwork</button>
          <button class="btn small" data-remove ${covers.some(Boolean) ? '' : 'disabled'}>Remove</button>
          <input type="file" accept="image/jpeg,image/png,image/webp" hidden />
        </div>
        <div class="modal-body">
          <div data-panel="0">
            ${main('title')}
            <div class="form-row">${main('artist')}${main('album_artist')}</div>
            ${main('album')}
            <div class="form-row">${main('genre')}${main('year')}</div>
            <div class="form-row">${main('track_number')}${main('disc_number')}</div>
          </div>
          <div data-panel="1" hidden>
            <div class="form-row">${extra('composer')}${extra('lyricist')}</div>
            <div class="form-row">${extra('conductor')}${extra('label')}</div>
            <div class="form-row">${extra('grouping')}${extra('bpm')}</div>
            ${extra('copyright')}
            ${extra('comment')}
          </div>
          <div data-panel="2" hidden>${extra('lyrics')}</div>
          <div data-panel="3" hidden>${allTags}</div>
        </div>
      </div>
      <div class="modal-footer">
        <span class="compare-summary">Saved into the song file${count > 1 ? 's' : ''}</span>
        <button class="btn" id="btn-cancel-edit">Cancel</button>
        <button class="btn primary" id="btn-save-edit">Save Changes</button>
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  modal.querySelector('.modal-close').addEventListener('click', () => modal.remove());
  modal.querySelector('#btn-cancel-edit').addEventListener('click', () => modal.remove());
  modal.addEventListener('click', e => { if (e.target === modal) modal.remove(); });

  const lyrics = modal.querySelector('#edit-lyrics');
  if (count === 1 && files && !current.lyrics.value) {
    lyrics.placeholder = 'Looking for lyrics…';
    invoke('get_lyrics', { id: ids[0], online: true }).then(found => {
      lyrics.placeholder = found ? '' : 'No lyrics found';
      // Shown as an edit, so saving puts them in the file.
      if (found && !lyrics.value) lyrics.value = found.text;
    }).catch(() => { lyrics.placeholder = 'Could not look for lyrics'; });
  }

  modal.querySelectorAll('[data-tab]').forEach(tab => tab.addEventListener('click', () => {
    modal.querySelectorAll('[data-tab]').forEach(t => t.setAttribute('aria-selected', t === tab));
    modal.querySelectorAll('[data-panel]').forEach(p => { p.hidden = p.dataset.panel !== tab.dataset.tab; });
  }));

  // null keeps the artwork, '' removes it, anything else replaces it.
  let cover = null;
  const picker = modal.querySelector('input[type="file"]');
  const showCover = note => {
    modal.querySelector('.cover-stack').innerHTML = coverHtml(cover, 'New album art');
    modal.querySelector('.edit-art small').textContent = note;
    modal.querySelector('[data-remove]').disabled = !cover;
  };
  modal.querySelector('[data-upload]').addEventListener('click', () => picker.click());
  modal.querySelector('[data-remove]').addEventListener('click', () => {
    cover = '';
    showCover('Cover will be removed');
  });
  picker.addEventListener('change', async () => {
    const [file] = picker.files;
    picker.value = '';
    if (!file) return;
    try {
      cover = await readCover(file);
      showCover('New cover');
    } catch {
      toast('That image could not be opened', 'error');
    }
  });

  const save = modal.querySelector('#btn-save-edit');
  save.addEventListener('click', async () => {
    const updates = {};
    const extras = {};
    modal.querySelectorAll('[data-field]:not(:disabled)').forEach(input => {
      const name = input.dataset.field;
      const value = input.value.trim();
      // Only what was typed over is saved; clearing a shown value empties it.
      if (value === current[name].value.trim() || (name === 'title' && !value)) return;
      if (name in EXTRA_FIELDS) extras[name] = value;
      else updates[name] = NUMBER_FIELDS.has(name) ? parseInt(value, 10) || 0 : value;
    });

    if (cover === null && !Object.keys(updates).length && !Object.keys(extras).length) {
      toast('No changes to save', 'error');
      return;
    }

    save.disabled = true;
    try {
      const failed = await invoke('save_tags', { ids, updates, extra: extras, cover });
      if (failed.length) {
        console.warn(failed);
        toast(`${failed.length} file${failed.length > 1 ? 's' : ''} could not be written. ${failed[0]}`, 'error');
      } else {
        toast(`Updated ${count} track${count > 1 ? 's' : ''}`, 'ok');
      }
      modal.remove();
      clearSelection();
      await loadLibrary();
    } catch (err) {
      toast(`Failed to update: ${err}`, 'error');
      save.disabled = false;
    }
  });
}

// ============================================================================
// Album Info Lookup
// ============================================================================

// Titles are compared without bracketed notes, punctuation or case.
const titleKey = title => (title || '')
  .replace(/\(.*?\)|\[.*?\]/g, '')
  .replace(/[^\p{L}\p{M}\p{N}]/gu, '')
  .toLowerCase();

/** Pairs each selected song with its entry in the album, with what would change. */
function compareWithAlbum(selected, entries) {
  return selected.map(track => {
    // The title decides; the track number is only a fallback for renamed songs.
    const found = entries.find(s => titleKey(s.title) === titleKey(track.title))
      || entries.find(s => track.track_number && s.track_number === track.track_number);
    const changes = found
      ? Object.keys(EDIT_FIELDS)
        .filter(name => found[name] && String(found[name]) !== String(track[name] || ''))
        .map(name => ({ name, before: track[name] || '', after: found[name] }))
      : [];
    return { track, found, changes };
  });
}

function comparisonHtml(rows, cover, skipFields, skipTracks) {
  const matched = rows.filter(r => r.found);
  const names = Object.keys(EDIT_FIELDS).filter(name => matched.some(r => r.changes.some(c => c.name === name)));
  const chip = (name, label) =>
    `<label><input type="checkbox" class="track-checkbox" data-take="${name}" ${skipFields.has(name) ? '' : 'checked'} /> ${label}</label>`;
  const current = getArtworkSrc((matched[0] || rows[0]).track.artwork_data);

  return `
    <div class="compare-covers">
      <figure>${coverHtml(current, 'Current cover')}<figcaption>Before</figcaption></figure>
      <span aria-hidden="true">→</span>
      <figure>${coverHtml(cover, 'New cover')}<figcaption>After</figcaption></figure>
    </div>
    <div class="compare-take">
      ${names.map(name => chip(name, EDIT_FIELDS[name])).join('')}
      ${cover && matched.length ? chip('cover', 'Cover') : ''}
    </div>
    ${rows.map(({ track, found, changes }) => `
      <div class="compare-track">
        <label class="compare-title">
          <input type="checkbox" class="track-checkbox" data-track="${escapeHtml(track.id)}" ${found ? '' : 'disabled'} ${found && !skipTracks.has(track.id) ? 'checked' : ''} />
          ${escapeHtml(track.title || 'Unknown')}
        </label>
        ${!found ? '<small>Not in this album, so left as it is</small>'
          : !changes.length ? '<small>Details already match</small>'
          : `<table>${changes.map(c => `
              <tr data-change="${c.name}" class="${skipFields.has(c.name) ? 'skipped' : ''}">
                <th>${EDIT_FIELDS[c.name]}</th>
                <td class="was">${escapeHtml(String(c.before || '—'))}</td>
                <td aria-hidden="true">→</td>
                <td>${escapeHtml(String(c.after))}</td>
              </tr>`).join('')}</table>`}
      </div>`).join('')}`;
}

async function openAlbumInfoModal() {
  const selected = state.library.tracks.filter(t => state.selectedTracks.has(t.id));
  if (!selected.length) return;
  const [firstTrack] = selected;

  const modal = document.createElement('div');
  modal.id = 'mb-modal';
  modal.className = 'modal-overlay';
  modal.innerHTML = `
    <div class="modal glass xwide">
      <div class="modal-header">
        <h2>Find Album Info</h2>
        <button class="icon-btn modal-close" aria-label="Close">${icon('close')}</button>
      </div>
      <div class="modal-body">
        <div class="mb-search-row">
          <input type="text" id="mb-album" placeholder="Album name" value="${escapeHtml(firstTrack.album || '')}" />
          <input type="text" id="mb-artist" placeholder="Artist" value="${escapeHtml(firstTrack.artist || '')}" />
          <button class="btn primary" id="btn-mb-search">Search</button>
        </div>
        <div class="compare-layout">
          <div id="mb-results" class="mb-results">
            <div class="empty">Search Apple Music’s catalogue</div>
          </div>
          <div class="compare-pane"><div class="empty">Pick an album to see what would change</div></div>
        </div>
      </div>
      <div class="modal-footer">
        <span class="compare-summary"></span>
        <button class="btn" data-cancel>Cancel</button>
        <button class="btn primary" data-apply disabled>Apply Changes</button>
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  modal.querySelector('.modal-close').addEventListener('click', () => modal.remove());
  modal.querySelector('[data-cancel]').addEventListener('click', () => modal.remove());
  modal.addEventListener('click', e => { if (e.target === modal) modal.remove(); });

  const resultsEl = modal.querySelector('#mb-results');
  const paneEl = modal.querySelector('.compare-pane');
  const applyBtn = modal.querySelector('[data-apply]');
  const summaryEl = modal.querySelector('.compare-summary');
  const details = new Map();
  // What the person unticked stays unticked while they try other albums.
  const skipFields = new Set();
  const skipTracks = new Set();
  let shown = null;
  let asked = 0;

  const picked = () => shown.rows
    .filter(r => r.found && !skipTracks.has(r.track.id))
    .map(r => ({
      id: r.track.id,
      updates: Object.fromEntries(r.changes.filter(c => !skipFields.has(c.name)).map(c => [c.name, c.after])),
    }));
  const takesCover = () => Boolean(shown.cover) && !skipFields.has('cover');

  function summarise() {
    const songs = shown ? picked().filter(p => takesCover() || Object.keys(p.updates).length) : [];
    applyBtn.disabled = !songs.length;
    summaryEl.textContent = shown ? `${songs.length} of ${selected.length} songs will change` : '';
  }

  function clearPane(html) {
    shown = null;
    paneEl.innerHTML = html;
    summarise();
  }

  async function preview(release, button) {
    resultsEl.querySelectorAll('.mb-release').forEach(el => el.classList.toggle('active', el === button));
    const request = ++asked;
    clearPane('<div class="loading"><div class="spinner"></div></div>');
    try {
      const key = `${release.source}:${release.id}`;
      if (!details.has(key)) details.set(key, await invoke('meta_release', { id: release.id }));
      // A later click wins over a slower earlier one.
      if (request !== asked) return;
      const { cover, tracks } = details.get(key);
      shown = { cover, rows: compareWithAlbum(selected, tracks) };
      paneEl.innerHTML = comparisonHtml(shown.rows, cover, skipFields, skipTracks);
      paneEl.scrollTop = 0;
      summarise();
    } catch (err) {
      if (request === asked) clearPane(`<div class="empty">${escapeHtml(String(err))}</div>`);
    }
  }

  paneEl.addEventListener('change', e => {
    const { take, track } = e.target.dataset;
    const skip = take ? skipFields : skipTracks;
    if (e.target.checked) skip.delete(take || track);
    else skip.add(take || track);
    if (take) {
      paneEl.querySelectorAll(`[data-change="${take}"]`).forEach(row => row.classList.toggle('skipped', !e.target.checked));
    }
    summarise();
  });

  async function search() {
    const album = modal.querySelector('#mb-album').value.trim();
    const artist = modal.querySelector('#mb-artist').value.trim();

    if (!album && !artist) {
      toast('Enter album or artist to search', 'error');
      return;
    }

    const request = ++asked;
    clearPane('<div class="empty">Pick an album to see what would change</div>');
    resultsEl.innerHTML = '<div class="loading"><div class="spinner"></div></div>';

    try {
      const releases = await invoke('meta_search', { album, artist });
      if (request !== asked) return;
      const rows = releases.map((release, i) => `
        <button class="mb-release" data-release="${i}">
          <img class="mb-release-cover" src="${escapeHtml(release.image)}" alt="" />
          <span class="mb-release-info">
            <span class="mb-release-title">${escapeHtml(release.title)}</span>
            <span class="mb-release-meta">${escapeHtml([
              release.artist,
              release.year,
              release.track_count && `${release.track_count} tracks`,
            ].filter(Boolean).join(' · '))}</span>
          </span>
        </button>`).join('');

      resultsEl.innerHTML = `
        ${rows ? `<div class="mb-releases">${rows}</div>` : '<div class="empty">No albums found</div>'}`;

      resultsEl.querySelectorAll('[data-release]').forEach(btn => {
        btn.addEventListener('click', () => preview(releases[Number(btn.dataset.release)], btn));
      });
      // The best match is shown straight away.
      if (releases.length) preview(releases[0], resultsEl.querySelector('[data-release]'));
    } catch (err) {
      if (request === asked) resultsEl.innerHTML = `<div class="empty">Search failed: ${escapeHtml(String(err))}</div>`;
    }
  }

  applyBtn.addEventListener('click', async () => {
    applyBtn.disabled = true;
    const songs = picked();
    const cover = takesCover() ? shown.cover : '';
    try {
      let changed = 0;
      for (const { id, updates } of songs) {
        if (Object.keys(updates).length) await invoke('update_tracks', { ids: [id], updates });
        if (cover || Object.keys(updates).length) changed++;
      }
      let coverNote = '';
      if (cover) {
        try {
          await invoke('set_cover', { ids: songs.map(p => p.id), url: cover });
        } catch (err) {
          console.warn(err);
          coverNote = ', but the cover could not be downloaded';
        }
      }
      toast(`Updated ${changed} of ${selected.length} tracks${coverNote}`, 'ok');
      modal.remove();
      clearSelection();
      await loadLibrary();
    } catch (err) {
      toast(`Failed to apply metadata: ${err}`, 'error');
      summarise();
    }
  });

  modal.querySelector('#btn-mb-search').addEventListener('click', () => search());
  if (firstTrack.album || firstTrack.artist) search();
}

// ============================================================================
// Playlist Functions
// ============================================================================

async function loadPlaylists() {
  try {
    state.playlists = await invoke('get_playlists');
    renderPlaylistsNav();
  } catch (err) {
    console.error('Failed to load playlists:', err);
  }
}

function renderPlaylistsNav() {
  const nav = document.getElementById('playlists-nav');
  if (!nav) return;

  if (state.playlists.length === 0) {
    nav.innerHTML = '<div class="nav-empty">No playlists</div>';
    return;
  }

  let html = '';
  state.playlists.forEach(pl => {
    html += `<button class="nav-item playlist-nav-item" data-playlist-id="${escapeHtml(pl.id)}">${icon('list')} ${escapeHtml(pl.name)}</button>`;
  });
  nav.innerHTML = html;

  nav.querySelectorAll('.playlist-nav-item').forEach(btn => {
    btn.addEventListener('click', () => openLibPlaylist(btn.dataset.playlistId));
  });
}

async function createNewPlaylist() {
  const playlist = await showCreatePlaylistModal();
  if (playlist) {
    toast(`Created playlist: ${playlist.name}`, 'ok');
  }
}

function showCreatePlaylistModal() {
  return new Promise((resolve) => {
    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.innerHTML = `
      <div class="modal glass">
        <div class="modal-header">
          <h2>Create Playlist</h2>
          <button class="icon-btn modal-close" aria-label="Close">${icon('close')}</button>
        </div>
        <div class="modal-body">
          <div class="form-group">
            <label>Name</label>
            <input type="text" id="new-playlist-name" placeholder="My Playlist" autofocus />
          </div>
        </div>
        <div class="modal-footer">
          <button class="btn" id="btn-cancel-playlist">Cancel</button>
          <button class="btn primary" id="btn-save-playlist">Create</button>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    const input = modal.querySelector('#new-playlist-name');
    const close = () => { modal.remove(); resolve(null); };

    modal.querySelector('.modal-close').addEventListener('click', close);
    modal.querySelector('#btn-cancel-playlist').addEventListener('click', close);
    modal.addEventListener('click', e => { if (e.target === modal) close(); });

    const save = async () => {
      const name = input.value.trim();
      if (!name) {
        input.focus();
        return;
      }
      try {
        const playlist = await invoke('create_playlist', { name });
        state.playlists.push(playlist);
        renderPlaylistsNav();
        modal.remove();
        resolve(playlist);
      } catch (err) {
        toast(`Failed to create: ${err}`, 'error');
      }
    };

    modal.querySelector('#btn-save-playlist').addEventListener('click', save);
    input.addEventListener('keydown', e => { if (e.key === 'Enter') save(); });
    setTimeout(() => input.focus(), 50);
  });
}

async function openLibPlaylist(playlistId, refresh = false) {
  if (!refresh) showView('lib-playlist');
  state.currentDetailContext = { type: 'playlist', playlistId };

  const content = document.getElementById('lib-playlist-content');
  if (!refresh) content.innerHTML = '<div class="loading"><div class="spinner"></div></div>';

  try {
    const [playlist, tracks] = await Promise.all([
      invoke('get_playlist_detail', { id: playlistId }),
      invoke('get_playlist_tracks', { playlistId }),
    ]);

    if (!playlist) {
      content.innerHTML = '<div class="empty">Playlist not found</div>';
      return;
    }

    let html = `
      <div class="detail-header">
        <div class="playlist-cover">${icon('list')}</div>
        <div class="detail-info">
          <div class="type">Playlist</div>
          <h1 id="playlist-title">${escapeHtml(playlist.name)}</h1>
          <div class="meta">${tracks.length} songs</div>
          <div class="detail-actions">
            ${playButtons()}
            <button class="btn" id="btn-export-playlist">Export</button>
            <button class="btn" id="btn-rename-playlist">Rename</button>
            <button class="btn danger" id="btn-delete-playlist">Delete</button>
          </div>
        </div>
      </div>
      <div class="detail-tracks"></div>`;

    content.innerHTML = html;

    bindPlayButtons(content, 'playlist', tracks);

    document.getElementById('btn-export-playlist').addEventListener('click', () => listening.exportPlaylist(playlist.name, tracks.map(t => t.id)));
    document.getElementById('btn-rename-playlist').addEventListener('click', () => renamePlaylist(playlistId));
    document.getElementById('btn-delete-playlist').addEventListener('click', () => deletePlaylist(playlistId));

    mountTracks(content.querySelector('.detail-tracks'), tracks, { key: `playlist:${playlistId}`, kind: 'playlist', showAlbum: true });
  } catch (err) {
    content.innerHTML = `<div class="empty">Failed to load playlist: ${err}</div>`;
  }
}

function showAddToPlaylistMenu(trackIds) {
  const modal = document.createElement('div');
  modal.id = 'add-to-playlist-modal';
  modal.className = 'modal-overlay';

  let options = '<button class="playlist-option new-playlist" id="btn-create-new-in-menu">+ Create New Playlist</button>';
  state.playlists.forEach(pl => {
    options += `<button class="playlist-option" data-playlist-id="${escapeHtml(pl.id)}">${escapeHtml(pl.name)}</button>`;
  });

  modal.innerHTML = `
    <div class="modal glass">
      <div class="modal-header">
        <h2>Add to Playlist</h2>
        <button class="icon-btn modal-close" aria-label="Close">${icon('close')}</button>
      </div>
      <div class="modal-body">
        <div class="playlist-options">${options}</div>
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  modal.querySelector('.modal-close').addEventListener('click', () => modal.remove());
  modal.addEventListener('click', e => { if (e.target === modal) modal.remove(); });

  modal.querySelector('#btn-create-new-in-menu').addEventListener('click', async () => {
    modal.remove();
    const newPlaylist = await showCreatePlaylistModal();
    if (newPlaylist) {
      try {
        const added = await invoke('add_to_playlist', { playlistId: newPlaylist.id, trackIds });
        toast(`Added ${added} track${added !== 1 ? 's' : ''} to "${newPlaylist.name}"`, 'ok');
        clearSelection();
      } catch (err) {
        toast(`Failed to add: ${err}`, 'error');
      }
    }
  });

  modal.querySelectorAll('.playlist-option[data-playlist-id]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const playlistId = btn.dataset.playlistId;
      try {
        const added = await invoke('add_to_playlist', { playlistId, trackIds });
        toast(`Added ${added} track${added !== 1 ? 's' : ''} to playlist`, 'ok');
        modal.remove();
        clearSelection();
      } catch (err) {
        toast(`Failed to add: ${err}`, 'error');
      }
    });
  });
}

// ============================================================================
// Genres
// ============================================================================

const NO_GENRE = 'No Genre';

function groupByGenre() {
  const groups = new Map();
  for (const track of state.library.tracks) {
    const name = (track.genre || '').trim() || NO_GENRE;
    const key = name.toLowerCase();
    if (!groups.has(key)) groups.set(key, { name, tracks: [] });
    groups.get(key).tracks.push(track);
  }
  return [...groups.values()].sort((a, b) =>
    (a.name === NO_GENRE) - (b.name === NO_GENRE) || a.name.localeCompare(b.name));
}

function genreTracks(genre) {
  return groupByGenre().find(g => g.name.toLowerCase() === genre.toLowerCase())?.tracks || [];
}

function renderGenres() {
  const content = document.getElementById('genres-content');
  const genres = groupByGenre();
  if (!genres.length) {
    content.innerHTML = `<div class="empty"><div class="empty-icon">${icon('tag')}</div>No genres in library</div>`;
    return;
  }

  const slice = pageSlice(genres, 'genres');
  content.innerHTML = slice.items.map(genre => {
    const artwork = getArtworkSrc(genre.tracks.find(t => t.artwork_data)?.artwork_data);
    return `
      <div class="album-card genre-card" data-genre="${escapeHtml(genre.name)}">
        ${artwork ? `<img src="${artwork}" alt="" loading="lazy" />` : `<div class="album-placeholder">${icon('tag')}</div>`}
        <div class="info">
          <div class="title">${escapeHtml(genre.name)}</div>
          <div class="sub">${genre.tracks.length} songs</div>
        </div>
      </div>`;
  }).join('') + pagerHtml(slice);
  bindPager(content, 'genres', renderGenres);

  content.querySelectorAll('.genre-card').forEach(card => {
    card.addEventListener('click', () => openLibGenre(card.dataset.genre));
  });
}

function openLibGenre(genre, refresh = false) {
  if (!refresh) showView('lib-genre');
  state.currentDetailContext = { type: 'genre', genre };
  const content = document.getElementById('lib-genre-content');
  const tracks = genreTracks(genre);

  content.innerHTML = `
    <div class="detail-header">
      <div class="playlist-cover">${icon('tag')}</div>
      <div class="detail-info">
        <div class="type">Genre</div>
        <h1>${escapeHtml(genre)}</h1>
        <div class="meta">${tracks.length} songs</div>
        <div class="detail-actions">
          ${playButtons()}
        </div>
      </div>
    </div>
    <div class="detail-tracks"></div>`;
  bindPlayButtons(content, 'genre', tracks);
  mountTracks(content.querySelector('.detail-tracks'), tracks, { key: `genre:${genre}`, kind: 'genre', showAlbum: true });
}

// ============================================================================
// Right-click menus
// ============================================================================

function selectTracks(ids) {
  state.selectedTracks.clear();
  ids.forEach(id => state.selectedTracks.add(id));
  document.querySelectorAll('.track-table').forEach(table => table.repaintSelection?.());
}

// Opens the folder that holds a file; opening the file itself would launch a player.
function openContainingFolder(path) {
  invoke('reveal_path', { path: path.replace(/[\\/][^\\/]*$/, '') })
    .catch(err => toast(`${err}`, 'error'));
}

function trackMenu(row) {
  const id = row.dataset.trackId;
  if (!state.selectedTracks.has(id)) selectTracks([id]);
  const ids = [...state.selectedTracks];
  const track = state.library.tracks.find(t => t.id === id);
  if (!track) return [];
  const one = ids.length === 1;
  const playlistId = state.currentView === 'lib-playlist' && state.currentDetailContext?.playlistId;

  return [
    { label: one ? 'Play' : `Play ${ids.length} Songs`, icon: 'play', action: () => {
      // A single song plays on from its place in the list, like a double-click.
      if (one) row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      else playTracks(ids.map(i => state.library.tracks.find(t => t.id === i)).filter(Boolean));
    } },
    ...listening.songMenu(ids, menuAt.x, menuAt.y),
    '-',
    { label: 'Add to Playlist…', icon: 'list', action: () => showAddToPlaylistMenu(ids) },
    { label: 'Edit Info…', icon: 'settings', action: openBulkEditModal },
    { label: 'Find Album Info…', icon: 'search', action: openAlbumInfoModal },
    '-',
    one && track.album && { label: 'Go to Album', icon: 'disc', action: () => openLibAlbum(track.album, '') },
    one && track.artist && { label: 'Go to Artist', icon: 'user', action: () => openLibArtist(track.artist) },
    one && { label: 'Open Containing Folder', icon: 'folder', action: () => openContainingFolder(track.path) },
    playlistId && '-',
    playlistId && { label: 'Remove from Playlist', icon: 'close', danger: true, action: () => removeFromPlaylist(playlistId, ids) },
  ];
}

async function removeFromPlaylist(playlistId, ids) {
  try {
    for (const trackId of ids) await invoke('remove_from_playlist', { playlistId, trackId });
    clearSelection();
    await openLibPlaylist(playlistId, true);
    toast(`Removed ${ids.length} song${ids.length > 1 ? 's' : ''}`, 'ok');
  } catch (err) {
    toast(`Failed to remove: ${err}`, 'error');
  }
}

/** Menu for a card or sidebar entry that stands for a set of library songs. */
function groupMenu(open, load) {
  const withTracks = action => async () => {
    try {
      const tracks = await load();
      if (tracks.length) action(tracks);
      else toast('No songs here');
    } catch (err) {
      toast(`${err}`, 'error');
    }
  };
  const edit = tracks => {
    selectTracks(tracks.map(t => t.id));
    openBulkEditModal();
  };
  return [
    { label: 'Open', icon: 'music', action: open },
    { label: 'Play', icon: 'play', action: withTracks(tracks => playTracks(tracks)) },
    { label: 'Shuffle', icon: 'shuffle', action: withTracks(shuffleTracks) },
    { label: 'Play Next', icon: 'next', action: withTracks(tracks => listening.enqueue(tracks, true)) },
    { label: 'Add to Queue', icon: 'queue', action: withTracks(tracks => listening.enqueue(tracks, false)) },
    '-',
    { label: 'Add to Playlist…', icon: 'list', action: withTracks(tracks => showAddToPlaylistMenu(tracks.map(t => t.id))) },
    { label: 'Edit Info…', icon: 'settings', action: withTracks(edit) },
    { label: 'Open Containing Folder', icon: 'folder', action: withTracks(tracks => openContainingFolder(tracks[0].path)) },
  ];
}

function menuItemsFor(target) {
  let el;
  if ((el = target.closest('.track-row[data-track-id]'))) return trackMenu(el);

  if ((el = target.closest('.genre-card'))) {
    const { genre } = el.dataset;
    return groupMenu(() => openLibGenre(genre), async () => genreTracks(genre));
  }
  if ((el = target.closest('.album-card'))) {
    const { album, artist } = el.dataset;
    return groupMenu(() => openLibAlbum(album, artist), () => invoke('get_album_tracks', { album, artist }));
  }
  if ((el = target.closest('.artist-card'))) {
    const { artist } = el.dataset;
    return groupMenu(() => openLibArtist(artist), () => invoke('get_artist_tracks', { artist }));
  }
  if ((el = target.closest('.playlist-nav-item'))) {
    const playlistId = el.dataset.playlistId;
    const [open, play] = groupMenu(() => openLibPlaylist(playlistId), () => invoke('get_playlist_tracks', { playlistId }));
    return [
      open,
      play,
      '-',
      { label: 'Rename…', icon: 'settings', action: () => renamePlaylist(playlistId) },
      { label: 'Delete Playlist', icon: 'close', danger: true, action: () => deletePlaylist(playlistId) },
    ];
  }

  // Sidebar
  if ((el = target.closest('.nav-item[data-view]'))) {
    return [{ label: 'Open', icon: 'music', action: () => el.click() }];
  }
  if (target.closest('#sidebar')) {
    return [{ label: 'New Playlist…', icon: 'plus', action: createNewPlaylist }];
  }
  return [];
}

// Where the menu opened, for entries that open a second one.
let menuAt = { x: 0, y: 0 };

function onContextMenu(e) {
  // Text fields keep the system menu (cut, copy, paste).
  if (e.target.closest('input:not([type="checkbox"]), textarea')) return;
  menuAt = { x: e.clientX, y: e.clientY };
  const items = menuItemsFor(e.target).filter(Boolean);
  if (!items.length) return;
  e.preventDefault();
  showMenu(e.clientX, e.clientY, items);
}

// ============================================================================
// Playlist rename and delete
// ============================================================================

/** A small in-app prompt: the desktop webview has no window.prompt or confirm. */
function ask({ title, message = '', value, okLabel, danger = false }) {
  return new Promise(resolve => {
    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.innerHTML = `
      <form class="modal glass">
        <div class="modal-header"><h2>${escapeHtml(title)}</h2></div>
        <div class="modal-body">
          ${message ? `<p>${escapeHtml(message)}</p>` : ''}
          ${value === undefined ? '' : '<div class="form-group"><input type="text" name="value" aria-label="Name" /></div>'}
        </div>
        <div class="modal-footer">
          <button type="button" class="btn" data-cancel>Cancel</button>
          <button type="submit" class="btn ${danger ? 'danger' : 'primary'}">${escapeHtml(okLabel)}</button>
        </div>
      </form>`;
    document.body.appendChild(modal);

    const input = modal.querySelector('input');
    const done = result => { modal.remove(); resolve(result); };
    modal.querySelector('[data-cancel]').addEventListener('click', () => done(null));
    modal.addEventListener('click', e => { if (e.target === modal) done(null); });
    modal.addEventListener('keydown', e => { if (e.key === 'Escape') done(null); });
    modal.querySelector('form').addEventListener('submit', e => {
      e.preventDefault();
      done(input ? input.value.trim() || null : true);
    });
    if (input) {
      input.value = value;
      input.select();
    } else {
      modal.querySelector('[data-cancel]').focus();
    }
  });
}

async function renamePlaylist(playlistId) {
  const playlist = state.playlists.find(p => p.id === playlistId);
  if (!playlist) return;
  const name = await ask({ title: 'Rename Playlist', value: playlist.name, okLabel: 'Rename' });
  if (!name || name === playlist.name) return;
  try {
    await invoke('rename_playlist', { id: playlistId, name });
    await loadPlaylists();
    if (state.currentView === 'lib-playlist' && state.currentDetailContext?.playlistId === playlistId) {
      await openLibPlaylist(playlistId, true);
    }
    toast('Playlist renamed', 'ok');
  } catch (err) {
    toast(`Failed to rename: ${err}`, 'error');
  }
}

async function deletePlaylist(playlistId) {
  const playlist = state.playlists.find(p => p.id === playlistId);
  if (!playlist) return;
  const ok = await ask({
    title: 'Delete Playlist',
    message: `Delete “${playlist.name}”? The songs stay in your library.`,
    okLabel: 'Delete',
    danger: true,
  });
  if (!ok) return;
  try {
    await invoke('delete_playlist', { id: playlistId });
    await loadPlaylists();
    if (state.currentView === 'lib-playlist' && state.currentDetailContext?.playlistId === playlistId) goBack();
    toast('Playlist deleted', 'ok');
  } catch (err) {
    toast(`Failed to delete: ${err}`, 'error');
  }
}

// ============================================================================
// Play and Shuffle
// ============================================================================

function shuffleTracks(tracks) {
  const mixed = [...tracks];
  for (let i = mixed.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [mixed[i], mixed[j]] = [mixed[j], mixed[i]];
  }
  playTracks(mixed);
}

function playButtons() {
  return `<button class="btn primary" data-play>${icon('play')} Play</button>
    <button class="btn" data-shuffle>${icon('shuffle')} Shuffle</button>`;
}

/** Views stay in the page when hidden, so each turntable needs its own SVG ids. */
let turntableCount = 0;

/** A turntable beside the page title, its record labelled with the cover. */
function addVinyl(header, tracks) {
  const art = getArtworkSrc(tracks.find(t => t.artwork_data)?.artwork_data);
  const id = `tt${++turntableCount}`;
  const belt = 'M17.5 151 L-28.3 45.6 A9 9 0 0 1 -21.9 33.2 L90.6 9.3 A103 103 0 1 1 17.5 151 Z';
  const ring = (r, cls) => `<circle class="${cls}" cx="112" cy="110" r="${r}" />`;
  const grooves = Array.from({ length: 19 }, (_, i) => ring(42 + i * 2.4, i % 6 === 5 ? 'tt-gap' : 'tt-groove')).join('');
  header.insertAdjacentHTML('beforeend', `
    <div class="vinyl" aria-hidden="true">
      <svg class="tt-deck" viewBox="0 0 344 220" width="344" height="220">
        <defs>
          <linearGradient id="${id}m" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stop-color="#f4f6f7" /><stop offset=".35" stop-color="#9aa1a7" />
            <stop offset=".55" stop-color="#e3e6e8" /><stop offset="1" stop-color="#6d747a" />
          </linearGradient>
          <clipPath id="${id}l"><circle cx="112" cy="110" r="33" /></clipPath>
        </defs>
        <g transform="translate(44 0)">
        <circle class="tt-shadow" cx="114" cy="114" r="103" />
        <circle cx="112" cy="110" r="102" fill="url(#${id}m)" />
        ${ring(100.5, 'tt-bevel')}
        ${ring(91, 'tt-recess')}
        <g class="tt-spin">
          ${ring(88, 'tt-record')}
          ${grooves}
          ${ring(34, 'tt-label')}
          ${art ? `<image href="${art}" x="79" y="77" width="66" height="66" preserveAspectRatio="xMidYMid slice" clip-path="url(#${id}l)" />` : ''}
        </g>
        <circle cx="112" cy="110" r="4" fill="url(#${id}m)" stroke="#444" stroke-width=".8" />
        <circle class="tt-shadow" cx="-18" cy="46" r="19" />
        <circle cx="-20" cy="42" r="18" fill="url(#${id}m)" />
        <circle class="tt-well" cx="-20" cy="42" r="13" />
        <circle cx="-20" cy="42" r="9" fill="url(#${id}m)" />
        <path class="tt-belt" d="${belt}" />
        <path class="tt-belt-run" d="${belt}" />
        <g class="tt-pulley"><circle cx="-20" cy="42" r="5.5" fill="url(#${id}m)" stroke="#444" stroke-width=".6" /><circle cx="-20" cy="38.5" r="1.2" fill="#222" /></g>
        <g class="tt-controls">
          <circle cx="-26" cy="193" r="11.5" fill="url(#${id}m)" /><text x="-26" y="196.5">33</text>
          <circle cx="1" cy="193" r="11.5" fill="url(#${id}m)" /><text x="1" y="196.5">45</text>
          <rect class="tt-slot" x="284" y="78" width="4" height="70" rx="2" />
          <rect x="278" y="109" width="16" height="8" rx="2" fill="url(#${id}m)" />
          <circle class="tt-led" cx="283" cy="166" r="3" />
          <circle cx="283" cy="186" r="12" fill="url(#${id}m)" /><circle class="tt-button" cx="283" cy="186" r="8" />
        </g>
        <text class="tt-brand" x="222" y="213">Spindle</text>
        </g>
      </svg>
      <div class="tt-sheen"></div>
      <svg class="tt-arm" viewBox="0 0 344 220" width="344" height="220">
        <defs>
          <linearGradient id="${id}a" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0" stop-color="#70777d" /><stop offset=".45" stop-color="#fbfcfc" /><stop offset="1" stop-color="#868d93" />
          </linearGradient>
        </defs>
        <g transform="translate(44 0)">
        <circle class="tt-shadow" cx="255" cy="56" r="21" />
        <circle cx="252" cy="52" r="20" fill="url(#${id}a)" />
        <circle class="tt-well" cx="252" cy="52" r="14" />
        <rect x="259" y="132" width="9" height="12" rx="2" fill="url(#${id}a)" />
        <g class="tonearm-arm">
          <path class="tt-rod-shadow" d="M252 52 V112 C252 134 263 140 262 158 L256 176" />
          <path class="tt-rod" d="M252 36 V112 C252 134 263 140 262 158 L256 176" />
          <rect x="243" y="17" width="18" height="24" rx="3" fill="url(#${id}a)" />
          <path class="tt-knurl" d="M243 23h18M243 29h18M243 35h18" />
          <g transform="rotate(18 254 184)">
            <rect class="tt-shell" x="248" y="173" width="12" height="21" rx="2.5" />
            <rect class="tt-cartridge" x="250" y="185" width="8" height="8" rx="1" />
            <path class="tt-lift" d="M260 178 h8" />
          </g>
          <circle cx="252" cy="52" r="8" fill="url(#${id}a)" stroke="#555" stroke-width=".8" />
        </g>
        </g>
      </svg>
    </div>`);
}

function bindPlayButtons(root, kind, tracks) {
  addVinyl(root.querySelector('.detail-header'), tracks);
  root.querySelector('[data-play]').addEventListener('click', () => playTracks(tableOrder(kind, tracks)));
  root.querySelector('[data-shuffle]').addEventListener('click', () => shuffleTracks(tracks));
}

function filteredSongs() {
  const q = document.getElementById('library-search').value.toLowerCase();
  if (!q) return state.library.tracks;
  return state.library.tracks.filter(t => [t.title, t.artist, t.album].some(v => (v || '').toLowerCase().includes(q)));
}

/** Every song on a library page, in the order its cards are listed. */
function listTracks(list) {
  if (list === 'songs') return tableOrder('songs', filteredSongs());
  if (list === 'genres') return groupByGenre().flatMap(g => g.tracks);
  const field = list === 'albums' ? 'album' : 'artist';
  let tracks = state.library.tracks;
  if (list === 'albums' && albumQuery()) {
    const names = new Set(matchingAlbums().map(a => (a.name || '').toLowerCase().trim()));
    tracks = tracks.filter(t => names.has((t.album || '').toLowerCase().trim()));
  }
  return [...tracks].sort((a, b) =>
    (a[field] || '').localeCompare(b[field] || '')
    || (a.disc_number || 0) - (b.disc_number || 0)
    || (a.track_number || 0) - (b.track_number || 0));
}

function setupListActions() {
  document.querySelectorAll('.view-actions [data-album-view]').forEach(btn => {
    btn.addEventListener('click', () => setAlbumView(btn.dataset.albumView));
  });
  document.querySelectorAll('[data-list]').forEach(bar => {
    bar.querySelector('[data-list-play]').addEventListener('click', () => playTracks(listTracks(bar.dataset.list)));
    bar.querySelector('[data-list-shuffle]').addEventListener('click', () => shuffleTracks(listTracks(bar.dataset.list)));
  });
}

// ============================================================================
// Now playing: links, waveform and the system's media controls
// ============================================================================

/** The playing song as the library knows it now, so edits and rescans are followed. */
function playingTrack() {
  const playing = state.player.track;
  return playing && (state.library.tracks.find(t => t.id === playing.id) || playing);
}

function showPlayingSong() {
  const track = playingTrack();
  if (!track || !state.library.tracks.some(t => t.id === track.id)) return;
  document.getElementById('library-search').value = '';
  showPageOf('songs', 'songs', state.library.tracks, track.id);
  if (state.currentView === 'library') renderLibrary();
  else showView('library');
  selectTracks([track.id]);
  document.querySelector(`#library-tracks .track-row[data-track-id="${CSS.escape(track.id)}"]`)
    ?.scrollIntoView({ block: 'center' });
}

function setupNowPlaying() {
  document.getElementById('player-title').addEventListener('click', showPlayingSong);
  document.getElementById('player-artwork').addEventListener('click', showPlayingSong);
  document.getElementById('player-artist').addEventListener('click', () => {
    const artist = playingTrack()?.artist;
    if (artist) openLibArtist(artist);
  });
  document.getElementById('player-album').addEventListener('click', () => {
    const album = playingTrack()?.album;
    if (album) openLibAlbum(album, '');
  });

  if (!('mediaSession' in navigator)) return;
  const on = (action, handler) => {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch {
      // This system does not offer the control.
    }
  };
  on('play', () => audio.play());
  on('pause', () => audio.pause());
  on('stop', () => audio.pause());
  on('previoustrack', playPrevious);
  on('nexttrack', playNext);
  on('seekto', e => { audio.currentTime = e.seekTime; });

  const report = () => {
    navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing';
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      navigator.mediaSession.setPositionState?.({
        duration: audio.duration,
        position: Math.min(audio.currentTime, audio.duration),
        playbackRate: audio.playbackRate,
      });
    }
  };
  ['play', 'pause', 'seeked', 'loadedmetadata'].forEach(name => engine.on(name, report));
}

function updateMediaMetadata(track) {
  if (!('mediaSession' in navigator)) return;
  const artwork = getArtworkSrc(track.artwork_data);
  navigator.mediaSession.metadata = new MediaMetadata({
    title: track.title || 'Unknown',
    artist: track.artist || '',
    album: track.album || '',
    artwork: artwork ? [{ src: artwork }] : [],
  });
}

async function applySeekStyle() {
  const wrap = document.querySelector('.seek-wrap');
  const track = state.player.track;
  const chosen = state.settings.seek_style || 'waveform';
  wrap.classList.toggle('wave', chosen !== 'slider');
  const style = waveform.setStyle(chosen);
  if (style === 'slider' || !track) return;
  const readable = await waveform.load(convertFileSrc(track.path));
  // The squiggle needs no file data; the others fall back to the plain slider.
  if (!readable && style !== 'squiggle') wrap.classList.remove('wave');
  else if (audio.duration) waveform.setProgress(audio.currentTime / audio.duration);
}

const queue = createQueue(state, () => listening.queueChanged());
const pages = createPages({
  state,
  escapeHtml: (...a) => escapeHtml(...a),
  toast: (...a) => toast(...a),
  ask: (...a) => ask(...a),
});

const listening = createListening({
  state,
  queue,
  escapeHtml: (...a) => escapeHtml(...a),
  formatTime,
  toast,
  ask,
  showView,
  loadLibrary,
  loadPlaylists,
  playTracks,
  jumpTo,
  load: loadTrack,
  mountTracks,
  playButtons,
  bindPlayButtons,
  setSleepFade(value) {
    sleepFade = value;
    applyVolume();
  },
  openSettings(section) {
    state.settingsSection = section;
    if (state.currentView === 'settings') renderSettings();
    else showView('settings');
  },
});

bootstrap();
