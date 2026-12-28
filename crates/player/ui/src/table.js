// Sorting, column sizing, paging, selection and right-click menus shared by the library pages.
import { icon } from './icons.js';

const PAGE_SIZES = [5, 10, 25, 50, 0]; // 0 = all
const MIN_COLUMN = 48;
const STORE_KEY = 'saavn.table';

// In the order first shown; dragging a header rearranges them.
const COLUMNS = {
  title: { label: 'Title', width: 'minmax(0, 1fr)' },
  artist: { label: 'Artist', width: 'minmax(0, 1fr)' },
  album: { label: 'Album', width: 'minmax(0, 1fr)' },
  genre: { label: 'Genre', width: '100px' },
  year: { label: 'Year', width: '64px' },
  track_number: { label: 'Track', width: '64px' },
  bitrate: { label: 'Bitrate', width: '84px' },
  format: { label: 'Codec', width: '64px' },
  duration: { label: 'Time', width: '64px' },
};
const DRAG_START = 5;
const SORT_FIELD = { duration: 'duration_secs' };

const saved = readPrefs();
// Sizes saved before 10 became the default are dropped once.
if (saved.version !== 2 || !PAGE_SIZES.includes(saved.pageSize)) delete saved.pageSize;
const prefs = { pageSize: 10, sort: {}, widths: {}, ...saved, version: 2 };
const pages = new Map();
let anchorId = null;

function readPrefs() {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY)) || {};
  } catch {
    return {};
  }
}

/** Every column in the saved order; ones added since it was saved go last but one. */
function columnOrder() {
  const order = (prefs.order || []).filter(col => col in COLUMNS);
  for (const [i, col] of Object.keys(COLUMNS).entries()) {
    if (!order.includes(col)) order.splice(i, 0, col);
  }
  return order;
}

function savePrefs() {
  localStorage.setItem(STORE_KEY, JSON.stringify(prefs));
}

export function applyColumnWidths() {
  const root = document.documentElement;
  for (const col of Object.keys(COLUMNS)) {
    if (prefs.widths[col]) root.style.setProperty(`--col-${col}`, `${prefs.widths[col]}px`);
    else root.style.removeProperty(`--col-${col}`);
  }
  root.classList.toggle('cols-sized', Object.keys(prefs.widths).length > 0);
}

// ---------------------------------------------------------------------------
// Paging
// ---------------------------------------------------------------------------

export function resetPage(key) {
  pages.delete(key);
}

/** The tracks in the order a table of this kind shows them. */
export function tableOrder(kind, tracks) {
  return sortTracks(tracks, prefs.sort[kind]);
}

/** Turns a table to the page that holds `id`. */
export function showPageOf(key, kind, tracks, id) {
  const index = tableOrder(kind, tracks).findIndex(t => t.id === id);
  if (index >= 0) pages.set(key, prefs.pageSize ? Math.floor(index / prefs.pageSize) : 0);
}

export function pageSlice(items, key) {
  const size = prefs.pageSize || items.length || 1;
  const count = Math.max(1, Math.ceil(items.length / size));
  const page = Math.min(pages.get(key) || 0, count - 1);
  pages.set(key, page);
  const start = page * size;
  return { items: items.slice(start, start + size), start, page, count, total: items.length };
}

function pageButton(glyph, label, target, disabled) {
  return `<button class="btn page-btn" data-page="${target}" title="${label}" aria-label="${label}" ${disabled ? 'disabled' : ''}>${icon(glyph)}</button>`;
}

export function pagerHtml({ items, start, page, count, total }) {
  if (!total) return '';
  const options = PAGE_SIZES.map(n =>
    `<option value="${n}" ${n === prefs.pageSize ? 'selected' : ''}>${n || 'All'}</option>`).join('');
  return `
    <div class="pager">
      <label>Page size <select class="page-size">${options}</select></label>
      <span class="pager-range">${start + 1}–${start + items.length} of ${total}</span>
      ${pageButton('first', 'First page', 0, page === 0)}
      ${pageButton('back', 'Previous page', page - 1, page === 0)}
      <span>Page ${page + 1} of ${count}</span>
      ${pageButton('forward', 'Next page', page + 1, page >= count - 1)}
      ${pageButton('last', 'Last page', count - 1, page >= count - 1)}
    </div>`;
}

// The pager sits under the view, outside what scrolls, so it fills the foot of the
// panel and a sideways scroll bar stays above it. It leaves with the list that drew it.
function dock(view, pager) {
  const marker = document.createComment('pager');
  pager.replaceWith(marker);
  if (view.nextElementSibling?.matches('.pager')) view.nextElementSibling.remove();
  view.after(pager);
  const watch = new MutationObserver(() => {
    if (marker.isConnected) return;
    pager.remove();
    watch.disconnect();
  });
  watch.observe(view, { childList: true, subtree: true });
}

export function bindPager(root, key, rerender) {
  const pager = root.querySelector('.pager');
  if (!pager) return;
  const view = root.closest('.view');
  dock(view, pager);
  const go = () => {
    rerender();
    view.scrollTop = 0;
  };
  pager.querySelector('.page-size').addEventListener('change', e => {
    prefs.pageSize = Number(e.target.value);
    savePrefs();
    pages.set(key, 0);
    go();
  });
  pager.querySelectorAll('[data-page]').forEach(btn => {
    btn.addEventListener('click', () => {
      pages.set(key, Number(btn.dataset.page));
      go();
    });
  });
}

// ---------------------------------------------------------------------------
// Track table
// ---------------------------------------------------------------------------

export function sortTracks(tracks, sort) {
  if (!sort) return tracks;
  const field = SORT_FIELD[sort.col] || sort.col;
  const dir = sort.dir === 'desc' ? -1 : 1;
  return [...tracks].sort((a, b) => {
    const x = a[field] || '';
    const y = b[field] || '';
    // Blank values stay at the bottom in both directions.
    if (!x || !y) return (x ? -1 : 0) + (y ? 1 : 0);
    return dir * (typeof x === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true, sensitivity: 'base' }));
  });
}

/**
 * Draws a track table into `el`.
 * opts: key (paging), kind (saved sort), showAlbum, selected (Set of ids),
 *       row(track, number, showAlbum), onPlay(track, orderedTracks)
 */
export function mountTrackTable(el, tracks, opts) {
  const { key, kind, showAlbum, selected, row, onPlay } = opts;
  const sort = prefs.sort[kind];
  const ordered = sortTracks(tracks, sort);
  const slice = pageSlice(ordered, key);
  const rerender = () => mountTrackTable(el, tracks, opts);

  const columns = columnOrder().filter(col => showAlbum || col !== 'album');
  const header = columns.map(col => {
    const { label } = COLUMNS[col];
    const active = sort?.col === col;
    const aria = active ? (sort.dir === 'desc' ? 'descending' : 'ascending') : 'none';
    return `<div class="track-${col} sortable" data-col="${col}" role="columnheader" aria-sort="${aria}" title="Click to sort by ${label}, drag to move">
      <span class="label">${label}</span>${active ? `<span class="sort-arrow">${sort.dir === 'desc' ? '▼' : '▲'}</span>` : ''}
      <span class="col-resize" title="Drag to resize, double-click to reset"></span>
    </div>`;
  }).join('');

  el.classList.add('track-table');
  el.style.setProperty('--cols', ['32px', '40px', ...columns.map(col => `var(--col-${col}, ${COLUMNS[col].width})`)].join(' '));
  el.innerHTML = `
    <div class="track-header">
      <div class="track-select"><input type="checkbox" class="select-all-checkbox track-checkbox-all" title="Select this page" /></div>
      <div class="track-num">#</div>
      ${header}
    </div>
    <div class="track-list">${slice.items.map((t, i) => row(t, slice.start + i + 1, showAlbum)).join('')}</div>
    ${pagerHtml(slice)}`;

  const rows = [...el.querySelectorAll('.track-row')];
  for (const r of rows) {
    for (const col of columns) r.append(r.querySelector(`.track-${col}`));
  }
  const selectAll = el.querySelector('.select-all-checkbox');

  const paint = () => {
    let count = 0;
    for (const r of rows) {
      const on = selected.has(r.dataset.trackId);
      if (on) count++;
      r.classList.toggle('selected', on);
      r.querySelector('.track-checkbox').checked = on;
    }
    selectAll.checked = rows.length > 0 && count === rows.length;
    selectAll.indeterminate = count > 0 && count < rows.length;
  };
  paint();
  el.repaintSelection = paint;


  selectAll.addEventListener('change', () => {
    for (const r of rows) {
      if (selectAll.checked) selected.add(r.dataset.trackId);
      else selected.delete(r.dataset.trackId);
    }
    paint();
  });

  for (const r of rows) {
    const id = r.dataset.trackId;
    r.addEventListener('click', e => {
      const toggle = e.metaKey || e.ctrlKey || e.target.type === 'checkbox';
      const from = ordered.findIndex(t => t.id === anchorId);
      if (e.shiftKey && from >= 0) {
        // The range runs through the whole sorted list, so it can span pages.
        const to = ordered.findIndex(t => t.id === id);
        if (!toggle) selected.clear();
        ordered.slice(Math.min(from, to), Math.max(from, to) + 1).forEach(t => selected.add(t.id));
      } else {
        // A plain click selects nothing; it only marks where a Shift range starts.
        if (!toggle) selected.clear();
        else if (selected.has(id)) selected.delete(id);
        else selected.add(id);
        anchorId = id;
      }
      paint();
    });
    r.addEventListener('dblclick', e => {
      if (e.target.type === 'checkbox') return;
      const track = ordered.find(t => t.id === id);
      if (track) onPlay(track, ordered);
    });
  }

  el.querySelectorAll('.sortable').forEach(cell => {
    const col = cell.dataset.col;
    cell.addEventListener('click', e => {
      if (e.target.classList.contains('col-resize')) return;
      // Ascending, then descending, then back to the original order.
      if (sort?.col !== col) prefs.sort[kind] = { col, dir: 'asc' };
      else if (sort.dir === 'asc') prefs.sort[kind] = { col, dir: 'desc' };
      else delete prefs.sort[kind];
      savePrefs();
      resetPage(key);
      rerender();
    });
    bindResize(el, cell, col);
    bindMove(el, cell, col, rerender);
  });

  bindPager(el, key, rerender);
  // A redrawn header has to be told again that it is at the top.
  const view = el.closest('.view');
  if (view) markStuck(view);
}

// Pointer events, because the window takes over native drag and drop for files.
function bindMove(table, cell, col, rerender) {
  cell.addEventListener('pointerdown', e => {
    if (e.button !== 0 || e.target.classList.contains('col-resize')) return;
    const startX = e.clientX;
    let dragging = false;
    let target = null;

    const aim = next => {
      target?.classList.remove('drop-target');
      target = next;
      target?.classList.add('drop-target');
    };
    const move = ev => {
      if (!dragging) {
        if (Math.abs(ev.clientX - startX) < DRAG_START) return;
        dragging = true;
        cell.setPointerCapture(e.pointerId);
        cell.classList.add('moving');
      }
      const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.sortable');
      aim(over && over !== cell && table.contains(over) ? over : null);
    };
    const stop = ev => {
      cell.removeEventListener('pointermove', move);
      cell.removeEventListener('pointerup', stop);
      cell.removeEventListener('pointercancel', stop);
      if (!dragging) return;
      cell.classList.remove('moving');
      // The click that follows a drag must not also sort.
      cell.addEventListener('click', ev => ev.stopImmediatePropagation(), { capture: true, once: true });
      const to = ev.type === 'pointerup' ? target?.dataset.col : null;
      aim(null);
      if (!to) return;
      const order = columnOrder();
      const at = order.indexOf(to);
      order.splice(order.indexOf(col), 1);
      order.splice(at, 0, col);
      prefs.order = order;
      savePrefs();
      rerender();
    };
    // Captured only once dragging, so a plain click still sorts.
    cell.addEventListener('pointermove', move);
    cell.addEventListener('pointerup', stop);
    cell.addEventListener('pointercancel', stop);
  });
}

function markStuck(target) {
  const top = target.getBoundingClientRect().top;
  let any = false;
  target.querySelectorAll('.track-header').forEach(header => {
    const stuck = header.getBoundingClientRect().top <= top + 1;
    header.classList.toggle('stuck', stuck);
    any ||= stuck;
  });
  target.classList.toggle('header-stuck', any);
}

document.addEventListener('scroll', ({ target }) => {
  if (target.classList?.contains('view')) markStuck(target);
}, true);

function bindResize(table, cell, col) {
  const handle = cell.querySelector('.col-resize');
  handle.addEventListener('click', e => e.stopPropagation());
  handle.addEventListener('dblclick', e => {
    e.stopPropagation();
    prefs.widths = {};
    savePrefs();
    applyColumnWidths();
  });
  handle.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = cell.getBoundingClientRect().width;
    let dragging = false;

    const move = ev => {
      if (!dragging) {
        if (Math.abs(ev.clientX - startX) < 3) return;
        dragging = true;
        // Pin every column at its current width so only the dragged one changes.
        table.querySelectorAll('.track-header .sortable').forEach(c => {
          prefs.widths[c.dataset.col] = Math.round(c.getBoundingClientRect().width);
        });
      }
      prefs.widths[col] = Math.max(MIN_COLUMN, Math.round(startWidth + ev.clientX - startX));
      applyColumnWidths();
    };
    const stop = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', stop);
      handle.removeEventListener('pointercancel', stop);
      if (dragging) savePrefs();
    };
    handle.setPointerCapture(e.pointerId);
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', stop);
    handle.addEventListener('pointercancel', stop);
  });
}

// ---------------------------------------------------------------------------
// Right-click menu
// ---------------------------------------------------------------------------

let menuEl = null;

export function closeMenu() {
  menuEl?.remove();
  menuEl = null;
}

/** items: [{ label, action, icon?, danger? }], falsy entries are skipped, '-' is a divider. */
export function showMenu(x, y, items) {
  closeMenu();
  menuEl = document.createElement('div');
  menuEl.className = 'context-menu glass';
  menuEl.setAttribute('role', 'menu');

  for (const item of items.filter(Boolean)) {
    if (item === '-') {
      menuEl.appendChild(document.createElement('hr'));
      continue;
    }
    const button = document.createElement('button');
    button.setAttribute('role', 'menuitem');
    if (item.danger) button.className = 'danger';
    button.innerHTML = item.icon ? icon(item.icon) : '<span class="ico"></span>';
    button.append(item.label);
    button.addEventListener('click', () => {
      closeMenu();
      item.action();
    });
    menuEl.appendChild(button);
  }

  document.body.appendChild(menuEl);
  const { width, height } = menuEl.getBoundingClientRect();
  menuEl.style.left = `${Math.max(8, Math.min(x, window.innerWidth - width - 8))}px`;
  menuEl.style.top = `${Math.max(8, Math.min(y, window.innerHeight - height - 8))}px`;
}

document.addEventListener('pointerdown', e => {
  if (menuEl && !menuEl.contains(e.target)) closeMenu();
}, true);
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeMenu(); });
document.addEventListener('scroll', closeMenu, true);
window.addEventListener('resize', closeMenu);
window.addEventListener('blur', closeMenu);
