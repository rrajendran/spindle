// The Stats and Sync pages.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
import { icon } from './icons.js';
import { monthOf, monthStats } from './statsmath.js';

export function createPages(ctx) {
  const { state, escapeHtml, toast, ask } = ctx;
  const $ = id => document.getElementById(id);
  const spinner = '<div class="loading"><div class="spinner"></div></div>';
  const empty = (glyph, text) => `<div class="empty"><div class="empty-icon">${icon(glyph)}</div>${text}</div>`;

  // ---- Stats ---------------------------------------------------------------

  const monthName = month => new Date(`${month}-15T12:00`).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  const hours = seconds => (seconds >= 3600 ? `${(seconds / 3600).toFixed(1)} h` : `${Math.round(seconds / 60)} min`);

  async function renderStats() {
    const content = $('stats-content');
    const picker = $('stats-month');
    let plays;
    try {
      plays = await invoke('get_plays');
    } catch (err) {
      content.innerHTML = `<div class="empty">${escapeHtml(String(err))}</div>`;
      return;
    }
    const months = [...new Set([monthOf(Date.now() / 1000), ...plays.map(p => monthOf(p.played_at))])].sort().reverse();
    const month = months.includes(picker.value) ? picker.value : months[0];
    picker.innerHTML = months.map(m => `<option value="${m}">${monthName(m)}</option>`).join('');
    picker.value = month;

    const stats = monthStats(plays, month);
    if (!stats.plays) {
      content.innerHTML = empty('bars', `Nothing played in ${monthName(month)} yet.<br>A song counts once you have heard half of it.`);
      return;
    }
    const most = Math.max(...stats.days);
    const ranked = (title, rows) => `<div class="card"><h3>${title}</h3>${rows.map((r, i) => `
      <div class="rank">
        <span class="num">${i + 1}</span>
        <div><div>${escapeHtml(r.name)}</div>${r.detail ? `<small>${escapeHtml(r.detail)}</small>` : ''}</div>
        <small>${r.plays} ${r.plays === 1 ? 'play' : 'plays'} · ${hours(r.seconds)}</small>
      </div>`).join('')}</div>`;
    content.innerHTML = `
      <div class="card">
        <h3>${stats.hours < 1 ? `${Math.round(stats.hours * 60)} minutes` : `${stats.hours.toFixed(1)} hours`} · ${stats.plays} plays</h3>
        <div class="day-chart" role="img" aria-label="Hours listened on each day">${stats.days.map((h, i) => `
          <div title="${i + 1}: ${hours(h * 3600)}"><i style="height:${most ? (h / most) * 100 : 0}%"></i><small>${i === 0 || (i + 1) % 5 === 0 ? i + 1 : ''}</small></div>`).join('')}
        </div>
      </div>
      <div class="stats-cols">${ranked('Top Songs', stats.songs)}${ranked('Top Artists', stats.artists)}</div>`;
  }

  // ---- Sync ----------------------------------------------------------------

  const sync = { devices: [], device: '', tab: 'playlists', picked: { playlists: new Set(), albums: new Set(), artists: new Set() }, running: false };
  let deviceRequest = 0;
  const size = bytes => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${(bytes / 1e6).toFixed(1)} MB`);

  /** What can be ticked on the current tab: [key, label, number of songs]. */
  function choices() {
    if (sync.tab === 'playlists') return state.playlists.map(p => [p.id, p.name, p.track_count]);
    const groups = new Map();
    for (const t of state.library.tracks) {
      const names = sync.tab === 'albums' ? [t.album] : (t.artist || '').split(/[,;&]/);
      for (const name of names.map(n => (n || '').trim()).filter(Boolean)) groups.set(name, (groups.get(name) || 0) + 1);
    }
    return [...groups].sort((a, b) => a[0].localeCompare(b[0])).map(([name, n]) => [name, name, n]);
  }

  async function chosenSongs() {
    const ids = [];
    const lists = [];
    for (const id of sync.picked.playlists) {
      const playlist = state.playlists.find(p => p.id === id);
      if (!playlist) continue;
      const tracks = await invoke('get_playlist_tracks', { playlistId: id });
      lists.push({ name: playlist.name, ids: tracks.map(t => t.id) });
      ids.push(...tracks.map(t => t.id));
    }
    const { albums, artists } = sync.picked;
    for (const t of state.library.tracks) {
      if (albums.has((t.album || '').trim()) || (t.artist || '').split(/[,;&]/).some(a => artists.has(a.trim()))) ids.push(t.id);
    }
    return { ids: [...new Set(ids)], lists };
  }

  async function renderSync() {
    const request = ++deviceRequest;
    const content = $('sync-content');
    if (!content.childElementCount) content.innerHTML = spinner;
    try {
      sync.devices = await invoke('list_devices');
    } catch (err) {
      content.innerHTML = `<div class="empty">${escapeHtml(String(err))}</div>`;
      return;
    }
    if (request !== deviceRequest) return;
    const usable = sync.devices.filter(d => d.id);
    if (!usable.some(d => d.id === sync.device)) sync.device = usable[0]?.id || '';
    content.dataset.seen = JSON.stringify(sync.devices.map(d => [d.id, d.name, d.note]));

    content.innerHTML = `
      ${sync.devices.map(d => `
        <button class="card device${d.id && d.id === sync.device ? ' on' : ''}" data-device="${escapeHtml(d.id)}" ${d.id ? '' : 'disabled'}>
          <strong>${escapeHtml(d.name)}</strong>
          <small>${escapeHtml(d.note || `${d.kind === 'phone' ? 'Phone' : 'Drive'} connected${d.free != null ? ` · ${size(d.free)} free` : ''}`)}</small>
        </button>`).join('') || empty('folder', 'Plug in a USB drive or a phone.<br>Android phones need USB debugging turned on. iPhones are not supported.')}
      ${sync.device ? `
      <div class="stats-cols">
        <div class="card">
          <h3>Copy to device</h3>
          <div class="segmented">${[['playlists', 'Playlists'], ['albums', 'Albums'], ['artists', 'Artists']].map(([k, l]) => `<button data-pick-tab="${k}" aria-pressed="${k === sync.tab}">${l}</button>`).join('')}</div>
          <input type="search" id="sync-filter" class="search-box small" placeholder="Filter..." aria-label="Filter" />
          <div class="pick-list"></div>
          <div class="srow"><small data-summary></small>
            <span class="range"><button class="btn" data-stop hidden>Stop</button><button class="btn primary" data-copy>Copy</button></span></div>
        </div>
        <div class="card"><h3>On this device</h3><div class="on-device">${spinner}</div></div>
      </div>` : ''}`;

    content.querySelectorAll('[data-device]:not([disabled])').forEach(b => b.addEventListener('click', () => {
      sync.device = b.dataset.device;
      renderSync();
    }));
    if (!sync.device) return;

    const list = content.querySelector('.pick-list');
    const summary = content.querySelector('[data-summary]');
    const copy = content.querySelector('[data-copy]');
    const summarise = async () => {
      const { ids } = await chosenSongs();
      const chosen = new Set(ids);
      const bytes = state.library.tracks.reduce((sum, t) => sum + (chosen.has(t.id) ? t.file_size : 0), 0);
      summary.textContent = ids.length ? `${ids.length} songs · ${size(bytes)}` : 'Tick what to copy';
      copy.disabled = sync.running || !ids.length;
    };
    const drawChoices = () => {
      const filter = $('sync-filter').value.toLowerCase();
      const rows = choices().filter(([, label]) => label.toLowerCase().includes(filter));
      list.innerHTML = rows.map(([key, label, n]) => `
        <label class="dupe"><input type="checkbox" value="${escapeHtml(key)}" ${sync.picked[sync.tab].has(key) ? 'checked' : ''} />
          <div>${escapeHtml(label)} <small>${n} songs</small></div></label>`).join('') || '<p class="hint">Nothing here.</p>';
    };
    list.addEventListener('change', e => {
      sync.picked[sync.tab][e.target.checked ? 'add' : 'delete'](e.target.value);
      summarise();
    });
    content.querySelectorAll('[data-pick-tab]').forEach(b => b.addEventListener('click', () => {
      sync.tab = b.dataset.pickTab;
      content.querySelectorAll('[data-pick-tab]').forEach(o => o.setAttribute('aria-pressed', o === b));
      drawChoices();
    }));
    $('sync-filter').addEventListener('input', drawChoices);
    content.querySelector('[data-stop]').addEventListener('click', () => invoke('cancel_sync'));
    copy.addEventListener('click', async () => {
      const device = sync.device;
      const stop = content.querySelector('[data-stop]');
      sync.running = true;
      copy.disabled = true;
      stop.hidden = false;
      try {
        const { ids, lists } = await chosenSongs();
        const done = await invoke('sync_to_device', { device, ids, lists });
        const parts = [`${done.copied} copied`, done.skipped && `${done.skipped} already there`, done.failed.length && `${done.failed.length} failed`, done.cancelled && 'stopped'];
        toast(parts.filter(Boolean).join(', '), done.failed.length ? 'error' : 'ok');
        if (done.failed.length) await ask({ title: 'Some songs were not copied', message: done.failed.slice(0, 8).join(' · '), okLabel: 'OK' });
      } catch (err) {
        toast(`${err}`, 'error');
      }
      sync.running = false;
      if (state.currentView === 'sync') renderSync();
    });
    drawChoices();
    summarise();
    showDeviceSongs(sync.device, content.querySelector('.on-device'));
  }

  async function showDeviceSongs(device, box) {
    try {
      const songs = await invoke('device_songs', { device });
      if (!songs.length) {
        box.innerHTML = '<p class="hint">No music on it yet.</p>';
        return;
      }
      const folders = new Map();
      for (const song of songs) {
        const cut = song.path.lastIndexOf('/');
        const folder = song.path.slice(0, Math.max(cut, 0)) || 'Music';
        if (!folders.has(folder)) folders.set(folder, []);
        folders.get(folder).push({ ...song, name: song.path.slice(cut + 1) });
      }
      box.innerHTML = `<p class="hint">${songs.length} songs · ${size(songs.reduce((s, f) => s + f.size, 0))} · ${songs.filter(s => s.in_library).length} from your library</p>
        ${[...folders].map(([folder, list]) => `
          <details><summary>${escapeHtml(folder)} <small>${list.length}</small></summary>
            ${list.map(s => `<div class="device-song"><span>${escapeHtml(s.name)}</span><small>${s.in_library ? 'In library' : 'Only on device'}</small></div>`).join('')}
          </details>`).join('')}`;
    } catch (err) {
      box.innerHTML = `<p class="hint">${escapeHtml(String(err))}</p>`;
    }
  }

  function setup() {
    $('stats-month').addEventListener('change', renderStats);
    $('btn-devices').addEventListener('click', renderSync);
    listen('sync-progress', e => {
      const [index, total, title] = e.payload;
      const summary = $('sync-content').querySelector('[data-summary]');
      if (summary) summary.textContent = `Copying ${index + 1} of ${total}: ${title}`;
    });
    // Notices a drive or phone being plugged in or pulled out while the page is open.
    let checking = false;
    setInterval(async () => {
      if (state.currentView !== 'sync' || sync.running || checking || document.hidden) return;
      checking = true;
      try {
        const now = await invoke('list_devices');
        if (JSON.stringify(now.map(d => [d.id, d.name, d.note])) !== $('sync-content').dataset.seen) await renderSync();
      } catch (err) {
        console.warn('Devices:', err);
      }
      checking = false;
    }, 4000);
  }

  return { setup, renderStats, renderSync };
}
