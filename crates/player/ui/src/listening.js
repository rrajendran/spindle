// Listening features around the player: the queue and lyrics panel, favorites and ratings,
// history and smart playlists, resume, sleep timer, mini player, duplicates and Last.fm.
const { invoke } = window.__TAURI__.core;
const { getCurrentWindow, LogicalSize } = window.__TAURI__.window;
import { BANDS, PRESETS, busyTracks, current, on, release, saveSound, sound } from './engine.js';
import { icon } from './icons.js';
import { closeMenu, showMenu } from './table.js';
import { OPERATORS, fieldFor, fieldGroups, matching } from './smartrules.js';

export const SMART_LISTS = {
  favorites: ['Favorites', 'heart', 'Songs you have marked with a heart.'],
  top: ['Top Rated', 'star', 'Rated four stars or more.'],
  recent: ['Recently Played', 'clock', 'The last 100 songs you heard.'],
  most: ['Most Played', 'bars', 'The 100 songs you play most.'],
  added: ['Recently Added', 'plus', 'The newest 100 songs in your library.'],
  stale: ['Not Played in a Month', 'moon', 'Songs you used to play.'],
  never: ['Never Played', 'music', 'Waiting for a first listen.'],
};

export function createListening(ctx) {
  const { state, queue, escapeHtml, formatTime, toast, ask } = ctx;
  const byId = id => state.library.tracks.find(t => t.id === id);
  const $ = id => document.getElementById(id);

  // ---- Favorites and ratings ----------------------------------------------

  const marks = new Map();
  const mark = id => marks.get(id) || { favorite: false, rating: 0 };

  async function loadMarks() {
    for (const m of await invoke('get_marks') || []) marks.set(m.id, m);
    paintMarks();
  }

  /** The heart and stars shown after a song's title. */
  function marksHtml(id) {
    const { favorite, rating } = mark(id);
    return `<span class="marks">${rating ? `<span class="stars" title="${rating} of 5">${'★'.repeat(rating)}</span>` : ''}
      <button class="fav${favorite ? ' on' : ''}" data-fav="${escapeHtml(id)}" aria-pressed="${favorite}" aria-label="Favorite">${icon(favorite ? 'heartFill' : 'heart')}</button></span>`;
  }

  function paintMarks() {
    document.querySelectorAll('.track-row .marks').forEach(el => {
      const id = el.closest('.track-row').dataset.trackId;
      el.outerHTML = marksHtml(id);
    });
    const id = state.player.track?.id;
    const button = $('btn-fav');
    const on = !!id && mark(id).favorite;
    button.innerHTML = icon(on ? 'heartFill' : 'heart');
    button.classList.toggle('on', on);
    button.setAttribute('aria-pressed', on);
  }

  async function setFavorite(ids, favorite) {
    try {
      await invoke('set_favorite', { ids, favorite });
      ids.forEach(id => marks.set(id, { ...mark(id), id, favorite }));
      paintMarks();
      if (state.currentView === 'lib-smart') renderSmart();
    } catch (err) {
      toast(`${err}`, 'error');
    }
  }

  async function setRating(ids, rating) {
    try {
      await invoke('set_rating', { ids, rating });
      ids.forEach(id => marks.set(id, { ...mark(id), id, rating }));
      paintMarks();
      if (state.currentView === 'lib-smart') renderSmart();
    } catch (err) {
      toast(`${err}`, 'error');
    }
  }

  const rateItems = ids => [5, 4, 3, 2, 1, 0].map(n => ({
    label: n ? '★'.repeat(n) + '☆'.repeat(5 - n) : 'No Rating',
    action: () => setRating(ids, n),
  }));

  // ---- Queue ---------------------------------------------------------------

  function enqueue(tracks, next) {
    if (!tracks.length) return;
    if (!state.player.track) {
      ctx.playTracks(tracks);
      return;
    }
    queue.insert(tracks, next);
    toast(next ? 'Playing next' : `Added ${tracks.length} to the queue`, 'ok');
  }

  /** Extra right-click entries for songs. */
  function songMenu(ids, x, y) {
    const tracks = ids.map(byId).filter(Boolean);
    const loved = ids.every(id => mark(id).favorite);
    return [
      { label: 'Play Next', icon: 'next', action: () => enqueue(tracks, true) },
      { label: 'Add to Queue', icon: 'queue', action: () => enqueue(tracks, false) },
      '-',
      { label: loved ? 'Remove from Favorites' : 'Add to Favorites', icon: loved ? 'heartFill' : 'heart', action: () => setFavorite(ids, !loved) },
      { label: 'Rate…', icon: 'star', action: () => setTimeout(() => showMenu(x, y, rateItems(ids))) },
    ];
  }

  // ---- Side panel: queue and lyrics ----------------------------------------

  const drawer = document.createElement('aside');
  drawer.id = 'drawer';
  drawer.className = 'glass panel hidden';
  drawer.innerHTML = `
    <header>
      <div class="segmented" role="tablist">
        <button data-tab="queue">Up Next</button>
        <button data-tab="lyrics">Lyrics</button>
      </div>
      <button class="icon-btn" data-close aria-label="Close">${icon('close')}</button>
    </header>
    <div class="drawer-body"></div>`;
  $('app').appendChild(drawer);
  const body = drawer.querySelector('.drawer-body');
  let tab = null;

  function openDrawer(name) {
    tab = tab === name ? null : name;
    drawer.classList.toggle('hidden', !tab);
    drawer.querySelectorAll('[data-tab]').forEach(b => b.setAttribute('aria-pressed', b.dataset.tab === tab));
    $('btn-queue').setAttribute('aria-pressed', tab === 'queue');
    $('btn-lyrics').setAttribute('aria-pressed', tab === 'lyrics');
    if (tab === 'queue') renderQueue();
    if (tab === 'lyrics') loadLyrics();
  }
  drawer.querySelector('[data-close]').addEventListener('click', () => openDrawer(tab));
  drawer.querySelectorAll('[data-tab]').forEach(b => b.addEventListener('click', () => {
    if (b.dataset.tab !== tab) openDrawer(b.dataset.tab);
  }));

  const UPCOMING = 200;

  function queueRow(track, index) {
    const playing = index === state.queueIndex;
    return `
      <div class="q-row${playing ? ' playing' : ''}" data-index="${index}" tabindex="0"
        title="${playing ? 'Now playing' : 'Double-click to play. Alt and arrow keys move it.'}">
        <span class="q-grip" aria-hidden="true">≡</span>
        <div class="q-text">
          <div class="title">${escapeHtml(track.title || 'Unknown')}</div>
          <div class="sub">${escapeHtml(track.artist || '')}</div>
        </div>
        <span class="q-time">${formatTime(track.duration_secs || 0)}</span>
        ${playing ? '<span></span>' : `<button class="icon-btn" data-drop aria-label="Remove from queue">${icon('close')}</button>`}
      </div>`;
  }

  function renderQueue() {
    if (tab !== 'queue') return;
    const from = Math.max(0, state.queueIndex);
    const shown = state.queue.slice(from, from + UPCOMING + 1);
    if (!shown.length) {
      body.innerHTML = '<div class="empty">Nothing queued. Right-click a song to add it.</div>';
      return;
    }
    const rest = state.queue.length - from - shown.length;
    body.innerHTML = `
      <h4>Now Playing</h4>${queueRow(shown[0], from)}
      <h4>Up Next${shown.length > 1 ? '<button class="btn small" data-clear>Clear</button>' : ''}</h4>
      ${shown.slice(1).map((t, i) => queueRow(t, from + 1 + i)).join('') || '<div class="empty">End of the queue.</div>'}
      ${rest > 0 ? `<div class="empty">and ${rest} more</div>` : ''}`;
    body.querySelector('[data-clear]')?.addEventListener('click', () => queue.clear());
    body.querySelectorAll('.q-row').forEach(bindQueueRow);
  }

  function bindQueueRow(row) {
    const index = Number(row.dataset.index);
    row.addEventListener('dblclick', () => ctx.jumpTo(index));
    row.querySelector('[data-drop]')?.addEventListener('click', () => queue.remove(index));
    row.addEventListener('keydown', e => {
      if (e.key === 'Enter') ctx.jumpTo(index);
      const step = { ArrowUp: -1, ArrowDown: 1 }[e.key];
      if (!step || !e.altKey) return;
      e.preventDefault();
      const to = Math.max(0, Math.min(state.queue.length - 1, index + step));
      queue.move(index, to);
      body.querySelector(`.q-row[data-index="${to}"]`)?.focus();
    });
    // Pointer events rather than HTML drag and drop, which the desktop window takes over.
    row.querySelector('.q-grip').addEventListener('pointerdown', down => {
      down.preventDefault();
      const grip = down.currentTarget;
      const rows = [...body.querySelectorAll('.q-row')];
      let target = index;
      const move = e => {
        const over = rows.find(r => e.clientY < r.getBoundingClientRect().bottom) || rows.at(-1);
        rows.forEach(r => r.classList.toggle('drop', r === over && r !== row));
        target = Number(over.dataset.index);
      };
      const up = () => {
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', up);
        grip.removeEventListener('pointercancel', up);
        rows.forEach(r => r.classList.remove('drop'));
        queue.move(index, target);
      };
      grip.setPointerCapture(down.pointerId);
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', up);
      grip.addEventListener('pointercancel', up);
    });
  }

  // ---- Lyrics ----------------------------------------------------------------

  let lyricsFor = null;
  let lines = []; // [{ at, el }]
  const fetching = new Map(); // id -> promise
  const noLyrics = new Set();

  /** Lyrics from the song file or, failing that, lrclib.net. */
  function fetchLyrics(id) {
    if (noLyrics.has(id)) return Promise.resolve(null);
    if (!fetching.has(id)) {
      fetching.set(id, invoke('get_lyrics', { id, online: true })
        .then(found => {
          if (!found) noLyrics.add(id);
          return found;
        })
        .finally(() => fetching.delete(id)));
    }
    return fetching.get(id);
  }

  let flushTimer = null;

  // Waits out any crossfade, so the song just left is no longer playing.
  function flushLyricsSoon() {
    clearTimeout(flushTimer);
    flushTimer = setTimeout(async () => {
      try {
        release(await invoke('flush_lyrics', { busy: busyTracks() }));
      } catch (err) {
        console.warn('Saving lyrics:', err);
      }
    }, 15000);
  }

  function parseSynced(text) {
    const offset = Number(text.match(/\[offset:\s*([+-]?\d+)\]/i)?.[1] || 0) / 1000;
    const out = [];
    for (const line of text.split(/\r?\n/)) {
      const stamps = [...line.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
      const words = line.replace(/\[[^\]]*\]/g, '').trim();
      stamps.forEach(s => out.push({ at: Number(s[1]) * 60 + Number(s[2]) - offset, words }));
    }
    return out.sort((a, b) => a.at - b.at);
  }

  async function loadLyrics() {
    if (tab !== 'lyrics') return;
    const track = state.player.track;
    lines = [];
    lyricsFor = track?.id;
    if (!track) {
      body.innerHTML = '<div class="empty">Play a song to see its lyrics.</div>';
      return;
    }
    body.innerHTML = '<div class="loading"><div class="spinner"></div></div>';
    let found = null;
    let problem = '';
    try {
      found = await fetchLyrics(track.id);
    } catch (err) {
      problem = String(err);
    }
    // The song or the panel may have changed while waiting.
    if (tab !== 'lyrics' || lyricsFor !== track.id) return;

    if (!found) {
      body.innerHTML = `<div class="empty"><p>${escapeHtml(problem || 'No lyrics found.')}</p></div>`;
      return;
    }

    const timed = found.synced ? parseSynced(found.text) : [];
    body.innerHTML = `
      <div class="lyrics">${timed.length
        ? timed.map(l => `<button class="lyric" data-at="${l.at}">${escapeHtml(l.words || '♪')}</button>`).join('')
        : `<pre>${escapeHtml(found.text)}</pre>`}</div>
      <p class="lyrics-source">From ${escapeHtml(found.source)}</p>`;
    lines = [...body.querySelectorAll('.lyric')].map(el => ({ at: Number(el.dataset.at), el }));
    lines.forEach(l => l.el.addEventListener('click', () => { current().currentTime = Math.max(0, l.at); }));
    followLyrics();
  }

  function followLyrics() {
    if (tab !== 'lyrics' || !lines.length) return;
    const now = current().currentTime + 0.2;
    let index = -1;
    while (index + 1 < lines.length && lines[index + 1].at <= now) index++;
    const line = lines[index]?.el;
    if (!line || line.classList.contains('now')) return;
    body.querySelector('.lyric.now')?.classList.remove('now');
    line.classList.add('now');
    body.scrollTo({ top: line.offsetTop - body.offsetTop - body.clientHeight / 2, behavior: 'smooth' });
  }

  // ---- Play counting and Last.fm --------------------------------------------

  let heard = 0;
  let lastTime = 0;
  let counted = false;
  let startedAt = 0;
  // The history row of the song now playing, once it has counted.
  let play = null;

  function savePlayTime() {
    if (play) invoke('set_play_seconds', { play, seconds: heard }).catch(err => console.warn(err));
  }
  const unsent = () => JSON.parse(localStorage.getItem('spindle.unsent') || '[]');

  async function scrobble(id, at) {
    // Anything that failed earlier goes first.
    const waiting = [...unsent(), { id, at }];
    while (waiting.length) {
      try {
        await invoke('lastfm_report', { id: waiting[0].id, startedAt: waiting[0].at });
        waiting.shift();
      } catch (err) {
        console.warn(err);
        break;
      }
    }
    localStorage.setItem('spindle.unsent', JSON.stringify(waiting.slice(-50)));
  }

  function countPlay() {
    const audio = current();
    const step = audio.currentTime - lastTime;
    lastTime = audio.currentTime;
    // Seeking does not count as listening.
    if (step > 0 && step < 2) heard += step;
    const track = state.player.track;
    if (!track || counted || !(audio.duration > 0) || heard < Math.min(audio.duration / 2, 240)) return;
    counted = true;
    invoke('mark_played', { id: track.id, seconds: heard }).then(row => { play = row; }).catch(() => {});
    const known = byId(track.id);
    if (known) {
      known.play_count += 1;
      known.last_played = Math.floor(Date.now() / 1000);
    }
    if (audio.duration > 30) scrobble(track.id, startedAt);
  }

  // ---- Resume where you left off --------------------------------------------

  function remember() {
    if (!state.player.track) return;
    const from = Math.max(0, state.queueIndex - 200);
    localStorage.setItem('spindle.session', JSON.stringify({
      ids: state.queue.slice(from, from + 1000).map(t => t.id),
      index: state.queueIndex - from,
      position: current().currentTime,
    }));
  }

  function resume() {
    const saved = JSON.parse(localStorage.getItem('spindle.session') || 'null');
    if (!saved || state.player.track) return;
    const playing = saved.ids[saved.index];
    const tracks = saved.ids.map(byId).filter(Boolean);
    const index = tracks.findIndex(t => t.id === playing);
    if (index < 0) return;
    queue.restore(tracks, index);
    ctx.load(tracks[index], saved.position);
  }

  // ---- Sleep timer -----------------------------------------------------------

  let sleepAt = 0;
  let sleepAtEnd = false;
  let sleepTick = 0;

  function sleep(minutes) {
    clearInterval(sleepTick);
    sleepAtEnd = minutes === 'end';
    sleepAt = typeof minutes === 'number' && minutes ? Date.now() + minutes * 60000 : 0;
    ctx.setSleepFade(1);
    paintSleep();
    if (sleepAt) sleepTick = setInterval(() => {
      const left = (sleepAt - Date.now()) / 1000;
      if (left <= 0) {
        current().pause();
        sleep(0);
      } else {
        // Fades away over the last fifteen seconds.
        ctx.setSleepFade(Math.min(1, left / 15));
        paintSleep();
      }
    }, 500);
    toast(sleepAtEnd ? 'Stopping after this song' : minutes ? `Stopping in ${minutes} minutes` : 'Sleep timer off', 'ok');
  }

  function paintSleep() {
    const badge = $('sleep-left');
    badge.textContent = sleepAtEnd ? 'End of song' : sleepAt ? formatTime(Math.max(0, (sleepAt - Date.now()) / 1000)) : '';
    badge.classList.toggle('hidden', !badge.textContent);
  }

  /** True once if playback should stop now that a song has finished. */
  function takeSleepAtEnd() {
    if (!sleepAtEnd) return false;
    sleepAtEnd = false;
    paintSleep();
    return true;
  }

  const sleepItems = () => [
    ...[15, 30, 45, 60, 90].map(n => ({ label: `${n} minutes`, action: () => sleep(n) })),
    { label: 'End of this song', action: () => sleep('end') },
    (sleepAt || sleepAtEnd) && { label: 'Turn Off', icon: 'close', action: () => sleep(0) },
  ];

  // ---- Mini player -------------------------------------------------------------

  let fullSize = null;

  async function setMini(mini) {
    closeMenu();
    if (mini === document.body.classList.contains('mini')) return;
    document.body.classList.toggle('mini', mini);
    try {
      const win = getCurrentWindow();
      const mac = document.body.classList.contains('macos');
      if (mini) {
        await win.setDecorations(false);
        fullSize = { width: window.innerWidth, height: window.innerHeight };
        await win.setMinSize(new LogicalSize(360, 190));
        await win.setSize(new LogicalSize(400, 200));
        await win.setAlwaysOnTop(true);
      } else {
        await win.setAlwaysOnTop(false);
        await win.setDecorations(true);
        // Removing the frame also drops the see-through title bar on macOS.
        if (mac) await win.setTitleBarStyle('overlay');
        await win.setSize(new LogicalSize(fullSize?.width || 1100, fullSize?.height || 720));
        await win.setMinSize(new LogicalSize(780, 500));
      }
    } catch (err) {
      console.warn('Mini player:', err);
    }
  }

  // ---- Smart playlists ----------------------------------------------------------

  let ownLists = [];
  const ownList = kind => ownLists.find(l => `own:${l.id}` === kind);

  async function loadSmartLists() {
    ownLists = await invoke('get_smart_lists') || [];
    const nav = $('smart-custom');
    nav.innerHTML = ownLists.map(l => `<button class="nav-item" data-own="${escapeHtml(l.id)}">${icon('list')} ${escapeHtml(l.name)}</button>`).join('');
    nav.querySelectorAll('[data-own]').forEach(b => b.addEventListener('click', () => openSmart(`own:${b.dataset.own}`)));
    paintSmartNav();
  }

  function paintSmartNav() {
    const kind = state.currentView === 'lib-smart' ? state.currentDetailContext?.kind : null;
    document.querySelectorAll('[data-smart]').forEach(b => b.classList.toggle('active', b.dataset.smart === kind));
    document.querySelectorAll('[data-own]').forEach(b => b.classList.toggle('active', `own:${b.dataset.own}` === kind));
  }

  /** Makes or changes a smart playlist of the person's own. */
  function editSmart(list) {
    const rules = structuredClone(list?.rules.rules || [{ field: 'genre', op: 'contains', value: '' }]);
    const option = (value, label, chosen) => `<option value="${value}"${value === chosen ? ' selected' : ''}>${label}</option>`;
    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.innerHTML = `
      <form class="modal wide glass">
        <div class="modal-header"><h2>${list ? 'Edit Smart Playlist' : 'New Smart Playlist'}</h2></div>
        <div class="modal-body">
          <div class="form-group"><label for="sl-name">Name</label><input id="sl-name" name="name" required value="${escapeHtml(list?.name || '')}" /></div>
          <label class="rule-match">Songs that meet
            <select name="match" class="latest-language">${option('all', 'all', list?.rules.match)}${option('any', 'any', list?.rules.match)}</select>
            of these</label>
          <div class="rules"></div>
          <div><button type="button" class="btn small" data-more>${icon('plus')} Add condition</button></div>
          <p class="hint" data-count></p>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn" data-cancel>Cancel</button>
          <button type="submit" class="btn primary">Save</button>
        </div>
      </form>`;
    document.body.appendChild(modal);
    const form = modal.querySelector('form');
    const holder = modal.querySelector('.rules');
    const chosen = () => ({ match: form.match.value, rules });
    const count = () => {
      modal.querySelector('[data-count]').textContent = `${matching(state.library.tracks, chosen(), mark).length} songs match now`;
    };
    const draw = () => {
      holder.innerHTML = rules.map((r, i) => {
        const { type, get } = fieldFor(r.field);
        // Values already in the library are offered, except where each song's is its own.
        const values = type === 'text' && !['title', 'path', 'isrc', 'comment'].includes(r.field)
          ? [...new Set(state.library.tracks.map(t => get(t)).filter(Boolean))].sort().slice(0, 500) : [];
        return `<div class="rule" data-i="${i}">
          <select data-part="field" class="latest-language" aria-label="Field">${fieldGroups(state.library.tracks, rules).map(([name, fields]) => `<optgroup label="${name}">${fields.map(([k, l]) => option(escapeHtml(k), escapeHtml(l), escapeHtml(r.field))).join('')}</optgroup>`).join('')}</select>
          <select data-part="op" class="latest-language" aria-label="Comparison">${OPERATORS[type].map(([k, l]) => option(k, l, r.op)).join('')}</select>
          ${type === 'flag' ? '<span></span>' : `<input data-part="value" class="search-box small" aria-label="Value" required ${type === 'number' ? 'type="number" min="0" step="any"' : `list="sl-values-${i}"`} value="${escapeHtml(String(r.value ?? ''))}" />`}
          ${values.length ? `<datalist id="sl-values-${i}">${values.map(v => `<option value="${escapeHtml(v)}"></option>`).join('')}</datalist>` : ''}
          <button type="button" class="icon-btn" data-drop aria-label="Remove condition" ${rules.length > 1 ? '' : 'disabled'}>${icon('close')}</button>
        </div>`;
      }).join('');
      count();
    };
    holder.addEventListener('input', e => {
      const part = e.target.dataset.part;
      if (!part) return;
      const rule = rules[e.target.closest('.rule').dataset.i];
      rule[part] = e.target.value;
      if (part !== 'field') return count();
      rule.op = OPERATORS[fieldFor(rule.field).type][0][0];
      rule.value = '';
      draw();
    });
    holder.addEventListener('click', e => {
      const drop = e.target.closest('[data-drop]');
      if (!drop) return;
      rules.splice(drop.closest('.rule').dataset.i, 1);
      draw();
    });
    form.match.addEventListener('change', count);
    modal.querySelector('[data-more]').addEventListener('click', () => {
      rules.push({ field: 'rating', op: 'min', value: 4 });
      draw();
    });
    const close = () => modal.remove();
    modal.querySelector('[data-cancel]').addEventListener('click', close);
    modal.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const saved = { id: list?.id || crypto.randomUUID(), name: form.elements.name.value.trim(), rules: chosen() };
      if (!saved.name) return;
      try {
        await invoke('save_smart_list', { list: saved });
      } catch (err) {
        return toast(`${err}`, 'error');
      }
      close();
      await loadSmartLists();
      openSmart(`own:${saved.id}`);
    });
    draw();
    form.elements.name.focus();
  }

  async function deleteSmart(list) {
    const ok = await ask({ title: 'Delete Smart Playlist', message: `Delete “${list.name}”? The songs stay in your library.`, okLabel: 'Delete', danger: true });
    if (!ok) return;
    try {
      await invoke('delete_smart_list', { id: list.id });
    } catch (err) {
      return toast(`${err}`, 'error');
    }
    await loadSmartLists();
    ctx.showView('library');
  }

  function smartTracks(kind) {
    const all = state.library.tracks;
    if (ownList(kind)) return matching(all, ownList(kind).rules, mark);
    const month = Date.now() / 1000 - 30 * 86400;
    const by = key => [...all].sort((a, b) => key(b) - key(a));
    switch (kind) {
      case 'favorites': return all.filter(t => mark(t.id).favorite);
      case 'top': return by(t => mark(t.id).rating).filter(t => mark(t.id).rating >= 4);
      case 'recent': return by(t => t.last_played || 0).filter(t => t.last_played).slice(0, 100);
      case 'most': return by(t => t.play_count).filter(t => t.play_count > 0).slice(0, 100);
      case 'added': return by(t => t.date_added).slice(0, 100);
      case 'stale': return all.filter(t => t.last_played && t.last_played < month);
      default: return all.filter(t => !t.play_count);
    }
  }

  function renderSmart() {
    const kind = state.currentDetailContext?.kind;
    const own = ownList(kind);
    if (!own && !SMART_LISTS[kind]) return;
    const [name, glyph, hint] = own
      ? [escapeHtml(own.name), 'list', 'Your own rules.']
      : SMART_LISTS[kind];
    const content = $('lib-smart-content');
    const tracks = smartTracks(kind);
    paintSmartNav();
    content.innerHTML = `
      <div class="detail-header">
        <div class="playlist-cover">${icon(glyph)}</div>
        <div class="detail-info">
          <div class="type">Smart Playlist</div>
          <h1>${name}</h1>
          <div class="meta">${tracks.length} songs · ${hint}</div>
          <div class="detail-actions">${tracks.length ? ctx.playButtons() : ''}
            ${own ? '<button class="btn" data-edit-rules>Edit Rules</button><button class="btn danger" data-delete-rules>Delete</button>' : ''}</div>
        </div>
      </div>
      <div class="detail-tracks"></div>`;
    content.querySelector('[data-edit-rules]')?.addEventListener('click', () => editSmart(own));
    content.querySelector('[data-delete-rules]')?.addEventListener('click', () => deleteSmart(own));
    if (!tracks.length) return;
    ctx.bindPlayButtons(content, 'smart', tracks);
    ctx.mountTracks(content.querySelector('.detail-tracks'), tracks, { key: `smart:${kind}`, kind: 'smart', showAlbum: true });
  }

  function openSmart(kind) {
    ctx.showView('lib-smart');
    state.currentDetailContext = { type: 'smart', kind };
    renderSmart();
  }

  // ---- Duplicates ------------------------------------------------------------------

  const plain = text => (text || '').toLowerCase().replace(/\(.*?from.*?\)|\[.*?\]/g, '').replace(/[^\p{L}\p{M}\p{N}]+/gu, '');

  /** Same title, main artist and (within three seconds) length. Best copy first. */
  function duplicateGroups() {
    const named = new Map();
    for (const track of state.library.tracks) {
      const key = `${plain(track.title)}|${plain((track.artist || '').split(',')[0])}`;
      if (!named.has(key)) named.set(key, []);
      named.get(key).push(track);
    }
    const groups = [];
    for (const tracks of named.values()) {
      tracks.sort((a, b) => a.duration_secs - b.duration_secs);
      let group = [];
      for (const track of tracks) {
        if (group.length && track.duration_secs - group[0].duration_secs > 3) {
          if (group.length > 1) groups.push(group);
          group = [];
        }
        group.push(track);
      }
      if (group.length > 1) groups.push(group);
    }
    groups.forEach(g => g.sort((a, b) => b.bitrate - a.bitrate || b.file_size - a.file_size));
    return groups;
  }

  function renderDuplicates() {
    const content = $('lib-dupes-content');
    const groups = duplicateGroups();
    content.innerHTML = `
      <div class="view-header"><h2>Duplicates</h2>
        ${groups.length ? '<div class="view-actions"><button class="btn danger" data-trash>Move ticked to Trash</button></div>' : ''}
      </div>
      ${groups.length ? `<p class="hint">${groups.length} songs appear more than once. The best copy is left unticked.</p>` : '<div class="empty">No duplicates found.</div>'}
      ${groups.map(group => `
        <div class="card dupe-group">${group.map((t, i) => `
          <label class="dupe">
            <input type="checkbox" value="${escapeHtml(t.id)}" ${i ? 'checked' : ''} />
            <div>
              <div>${escapeHtml(t.title)} <small>${escapeHtml(t.album || '')} · ${formatTime(t.duration_secs)} · ${escapeHtml(t.format || '')}${t.bitrate ? ` ${t.bitrate} kbps` : ''} · ${(t.file_size / 1048576).toFixed(1)} MB</small></div>
              <small>${escapeHtml(t.path)}</small>
            </div>
          </label>`).join('')}
        </div>`).join('')}`;

    content.querySelector('[data-trash]')?.addEventListener('click', async () => {
      const ids = [...content.querySelectorAll('input:checked')].map(i => i.value);
      if (!ids.length) return toast('Tick the copies to remove');
      const emptied = groups.some(g => g.every(t => ids.includes(t.id)));
      if (emptied) return toast('Leave at least one copy of each song unticked', 'error');
      const ok = await ask({ title: 'Move to Trash', message: `Move ${ids.length} file${ids.length > 1 ? 's' : ''} to the Trash?`, okLabel: 'Move to Trash', danger: true });
      if (!ok) return;
      try {
        const moved = await invoke('trash_tracks', { ids });
        toast(`Moved ${moved} to the Trash`, 'ok');
      } catch (err) {
        toast(`${err}`, 'error');
      }
      await ctx.loadLibrary();
    });
  }

  // ---- Playlist files ---------------------------------------------------------------

  async function exportPlaylist(name, ids) {
    try {
      if (await invoke('export_m3u', { name, ids })) toast('Playlist exported', 'ok');
    } catch (err) {
      toast(`${err}`, 'error');
    }
  }

  async function importPlaylist() {
    try {
      const done = await invoke('import_m3u');
      if (!done) return;
      if (!done.added) return toast('None of those songs are in your library', 'error');
      await ctx.loadPlaylists();
      toast(`Imported “${done.name}”: ${done.added} songs${done.missing ? `, ${done.missing} not in your library` : ''}`, 'ok');
    } catch (err) {
      toast(`${err}`, 'error');
    }
  }

  // ---- Settings: sound and Last.fm --------------------------------------------------

  const decibels = v => `${v > 0 ? '+' : ''}${v} dB`;
  const bandName = f => (f < 1000 ? `${f} Hz` : `${f / 1000} kHz`);

  function renderSoundSettings(panel) {
    const preset = Object.keys(PRESETS).find(name => PRESETS[name].every((v, i) => v === sound.bands[i])) || 'Custom';
    panel.innerHTML = `
      <h3>Playback</h3>
      <div class="srow"><div><div>Gapless Playback</div><small>Starts the next song as the last one ends</small></div>
        <input type="checkbox" class="switch" data-sound="gapless" ${sound.gapless ? 'checked' : ''} /></div>
      <div class="srow"><div><div>Crossfade</div><small>Blends one song into the next</small></div>
        <span class="range"><input type="range" data-crossfade min="0" max="12" step="1" value="${sound.crossfade}" /><output>${sound.crossfade ? `${sound.crossfade} s` : 'Off'}</output></span></div>
      <div class="srow"><div><div>Volume Levelling</div><small>Evens out loud and quiet songs</small></div>
        <input type="checkbox" class="switch" data-sound="level" ${sound.level ? 'checked' : ''} /></div>
      <h3>Equalizer</h3>
      <div class="srow"><div><div>Equalizer</div></div>
        <span class="range">
          <select data-preset aria-label="Preset" class="latest-language">${[...Object.keys(PRESETS), 'Custom'].map(n => `<option${n === preset ? ' selected' : ''}${n === 'Custom' ? ' disabled' : ''}>${n}</option>`).join('')}</select>
          <input type="checkbox" class="switch" data-sound="eq" ${sound.eq ? 'checked' : ''} aria-label="Equalizer on" />
        </span></div>
      <div class="eq">${BANDS.map((f, i) => `
        <label><span>${bandName(f)}</span><input type="range" data-band="${i}" min="-12" max="12" step="1" value="${sound.bands[i]}" /><output>${decibels(sound.bands[i])}</output></label>`).join('')}
      </div>`;

    panel.querySelectorAll('[data-sound]').forEach(input => input.addEventListener('change', () => {
      sound[input.dataset.sound] = input.checked;
      saveSound();
    }));
    panel.querySelector('[data-crossfade]').addEventListener('input', e => {
      sound.crossfade = Number(e.target.value);
      e.target.nextElementSibling.textContent = sound.crossfade ? `${sound.crossfade} s` : 'Off';
      saveSound();
    });
    panel.querySelector('[data-preset]').addEventListener('change', e => {
      sound.bands = [...PRESETS[e.target.value]];
      sound.eq = true;
      saveSound();
      renderSoundSettings(panel);
    });
    panel.querySelectorAll('[data-band]').forEach(input => {
      input.addEventListener('input', () => {
        sound.bands = sound.bands.map((v, i) => (i === Number(input.dataset.band) ? Number(input.value) : v));
        sound.eq = true;
        panel.querySelector('[data-sound="eq"]').checked = true;
        input.nextElementSibling.textContent = decibels(Number(input.value));
        saveSound();
      });
      input.addEventListener('change', () => renderSoundSettings(panel));
    });
  }

  async function renderLastfm(panel) {
    let status = null;
    try {
      status = await invoke('lastfm_status');
    } catch (err) {
      console.warn(err);
    }
    let html = '<h3>Last.fm Scrobbling</h3>';
    if (status?.connected) {
      html += `<div class="srow"><div><div>Connected as ${escapeHtml(status.username)}</div><small>Songs are scrobbled once you have heard half</small></div>
        <button class="btn" data-off>Disconnect</button></div>`;
    } else if (status?.pending) {
      html += `<div class="srow"><div><div>Finish in your browser</div><small>Allow access on last.fm, then continue</small></div>
        <span class="range"><button class="btn" data-off>Cancel</button><button class="btn primary" data-finish>I've allowed it</button></span></div>`;
    } else {
      html += `
        <p class="hint">Needs your own free API key from <b>last.fm/api/account/create</b>. It stays on this computer.</p>
        <form class="lastfm">
          <input type="password" name="key" class="search-box small" placeholder="API key" autocomplete="off" required />
          <input type="password" name="secret" class="search-box small" placeholder="Shared secret" autocomplete="off" required />
          <button class="btn primary">Connect</button>
        </form>`;
    }
    panel.innerHTML = html;

    const run = async (command, args) => {
      try {
        await invoke(command, args);
      } catch (err) {
        toast(`${err}`, 'error');
      }
      renderLastfm(panel);
    };
    panel.querySelector('[data-off]')?.addEventListener('click', () => run('lastfm_disconnect'));
    panel.querySelector('[data-finish]')?.addEventListener('click', () => run('lastfm_finish'));
    panel.querySelector('form')?.addEventListener('submit', e => {
      e.preventDefault();
      const form = e.target;
      run('lastfm_connect', { apiKey: form.key.value, secret: form.secret.value });
    });
  }

  // ---- Wiring ------------------------------------------------------------------------

  function paintModes() {
    const { shuffle, repeat } = queue.modes;
    $('btn-shuffle').setAttribute('aria-pressed', shuffle);
    const button = $('btn-repeat');
    button.innerHTML = icon(repeat === 'one' ? 'repeatOne' : 'repeat');
    button.setAttribute('aria-pressed', repeat !== 'off');
    button.title = { off: 'Repeat: off', all: 'Repeat: all', one: 'Repeat: this song' }[repeat];
  }

  function setup() {
    $('btn-shuffle').addEventListener('click', () => queue.toggleShuffle());
    $('btn-repeat').addEventListener('click', () => queue.cycleRepeat());
    $('btn-queue').addEventListener('click', () => openDrawer('queue'));
    $('btn-lyrics').addEventListener('click', () => openDrawer('lyrics'));
    // With no title bar, the mini player is moved by dragging its background.
    $('app').addEventListener('mousedown', e => {
      if (e.button || !document.body.classList.contains('mini')) return;
      if (e.target.closest('button, input, .player-progress')) return;
      getCurrentWindow().startDragging().catch(err => console.warn('Mini player:', err));
    });
    $('btn-expand').addEventListener('click', () => setMini(false));
    $('btn-fav').addEventListener('click', () => {
      const id = state.player.track?.id;
      if (id) setFavorite([id], !mark(id).favorite);
    });
    $('btn-more').addEventListener('click', e => {
      const at = e.currentTarget.getBoundingClientRect();
      const { x, y } = { x: at.left, y: at.top };
      showMenu(x, y - 140, [
        { label: 'Sleep Timer…', icon: 'moon', action: () => setTimeout(() => showMenu(x, y - 260, sleepItems())) },
        { label: 'Equalizer and Sound…', icon: 'bars', action: () => ctx.openSettings('sound') },
        { label: 'Mini Player', icon: 'mini', action: () => setMini(true) },
      ]);
    });

    // Caught on the way down, so a heart click does not also select the row.
    for (const type of ['click', 'dblclick']) {
      document.addEventListener(type, e => {
        const heart = e.target.closest?.('[data-fav]');
        if (!heart) return;
        e.stopPropagation();
        if (type === 'click') setFavorite([heart.dataset.fav], !mark(heart.dataset.fav).favorite);
      }, true);
    }

    document.querySelectorAll('[data-smart]').forEach(b => b.addEventListener('click', () => openSmart(b.dataset.smart)));
    $('btn-import-playlist').addEventListener('click', importPlaylist);
    $('btn-add-smart').addEventListener('click', () => editSmart());
    loadSmartLists().catch(err => console.warn(err));
    $('btn-duplicates').addEventListener('click', () => {
      ctx.showView('lib-dupes');
      renderDuplicates();
    });

    on('timeupdate', () => { countPlay(); followLyrics(); });
    on('seeking', () => { lastTime = current().currentTime; });
    on('pause', () => { remember(); savePlayTime(); });
    setInterval(() => { if (!current().paused) remember(); }, 5000);
    window.addEventListener('beforeunload', () => { remember(); savePlayTime(); });

    paintModes();
    loadMarks().catch(err => console.warn(err));
  }

  return {
    setup,
    marksHtml,
    songMenu,
    enqueue,
    resume,
    takeSleepAtEnd,
    sleepingAtEnd: () => sleepAtEnd,
    renderSmart,
    renderDuplicates,
    exportPlaylist,
    renderSoundSettings,
    renderLastfm,
    queueChanged() {
      paintModes();
      renderQueue();
    },
    /** A song has just started from the beginning, or been restored part-way. */
    trackStarted(track, position = 0) {
      savePlayTime();
      play = null;
      heard = 0;
      lastTime = position;
      counted = false;
      startedAt = Math.floor(Date.now() / 1000);
      paintMarks();
      renderQueue();
      if (lyricsFor !== track.id) loadLyrics();
      fetchLyrics(track.id).catch(err => console.warn('Lyrics:', err));
      flushLyricsSoon();
      if (!position) invoke('lastfm_report', { id: track.id }).catch(err => console.warn(err));
    },
  };
}
