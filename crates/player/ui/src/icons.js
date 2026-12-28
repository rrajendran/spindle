// One monochrome line-icon set: 24px grid, drawn with the current text colour.
const solid = d => `<path d="${d}" fill="currentColor"/>`;
const line = d => `<path d="${d}"/>`;
const ring = (cx, cy, r) => `<circle cx="${cx}" cy="${cy}" r="${r}"/>`;
const speaker = solid('M4 9.5h3.2L12 5.6v12.8l-4.8-3.9H4z');

const ICONS = {
  menu: line('M4 7h16M4 12h16M4 17h10'),
  search: ring(11, 11, 6.5) + line('m16 16 4 4'),
  download: line('M12 4v11m-4.5-4.5L12 15l4.5-4.5M5 20h14'),
  music: line('M9 18V6l10-2v12') + ring(6.5, 18, 2.5) + ring(16.5, 16, 2.5),
  disc: ring(12, 12, 8.5) + ring(12, 12, 2.5),
  user: ring(12, 8, 3.8) + line('M4.5 20c.8-3.8 3.8-5.8 7.5-5.8s6.7 2 7.5 5.8'),
  list: line('M4 7h11M4 12h11M4 17h7') + line('M18 17V8l3 1.500') + ring(16, 17, 2),
  settings: line('M10.34 4.79 L10.83 2.47 L13.17 2.47 L13.66 4.79 L15.92 5.72 L17.91 4.44 L19.56 6.09 L18.28 8.08 L19.21 10.34 L21.53 10.83 L21.53 13.17 L19.21 13.66 L18.28 15.92 L19.56 17.91 L17.91 19.56 L15.92 18.28 L13.66 19.21 L13.17 21.53 L10.83 21.53 L10.34 19.21 L8.08 18.28 L6.09 19.56 L4.44 17.91 L5.72 15.92 L4.79 13.66 L2.47 13.17 L2.47 10.83 L4.79 10.34 L5.72 8.08 L4.44 6.09 L6.09 4.44 L8.08 5.72z') + ring(12, 12, 3),
  first: line('m17.500 5.500-6.500 6.500 6.500 6.500M7 5.500v13'),
  forward: line('m9.500 5.500 6.500 6.500-6.500 6.500'),
  last: line('m6.500 5.500 6.500 6.500-6.500 6.500M17 5.500v13'),
  plus: line('M12 5v14M5 12h14'),
  close: line('m6 6 12 12M18 6 6 18'),
  back: line('m14.500 5.500-6.500 6.500 6.500 6.500'),
  play: solid('M8 5.500v13l10.500-6.500z'),
  pause: solid('M7 5.500h3.500v13H7zM13.500 5.500H17v13h-3.500z'),
  prev: solid('M18.500 6v12L10 12z') + line('M6.500 6v12'),
  next: solid('M5.500 6v12L14 12z') + line('M17.500 6v12'),
  volume: speaker + line('M15.500 9a4.200 4.200 0 0 1 0 6M18 6.500a7.800 7.800 0 0 1 0 11'),
  volumeLow: speaker + line('M15.500 9a4.200 4.200 0 0 1 0 6'),
  mute: speaker + line('m15.500 9.500 5 5m0-5-5 5'),
  palette: ring(12, 12, 8.5) + solid('M12 3.500a8.500 8.500 0 0 1 0 17z'),
  bars: line('M5 14v-4M9.500 18V6M14.500 15V9M19 13v-2'),
  monitor: line('M4 5h16v11H4zM9 20h6M12 16v4'),
  folder: line('M3.500 6.500h6l2 2.500h9v9.500h-17z'),
  tag: line('M4 4h7.500l8.500 8.500-7.500 7.500L4 11.500z') + ring(8.500, 8.500, 1.300),
  shuffle: line('M4 7h3c5 0 5 10 10 10h3M4 17h3c2 0 3-1.500 4-3.200M13 10.200c1-1.700 2-3.200 4-3.200h3M17.500 4.500 20 7l-2.500 2.500M17.500 14.500 20 17l-2.500 2.500'),
  repeat: line('M17 3.500 20 6.500l-3 3M4 11.500v-1a4 4 0 0 1 4-4h12M7 20.500l-3-3 3-3M20 12.500v1a4 4 0 0 1-4 4H4'),
  repeatOne: line('M17 3.500 20 6.500l-3 3M4 11.500v-1a4 4 0 0 1 4-4h12M7 20.500l-3-3 3-3M20 12.500v1a4 4 0 0 1-4 4H4M11 10.500l1.500-1v5'),
  queue: line('M4 6h16M4 11h16M4 16h8') + solid('m15 14 6 3.500-6 3.500z'),
  lyrics: line('M4 5h16v11H10l-5 4v-4H4zM8 9h8M8 12h5'),
  heart: line('M12 20C6 15.500 3.500 12.500 3.500 9a4.500 4.500 0 0 1 8.500-2 4.500 4.500 0 0 1 8.500 2c0 3.500-2.500 6.500-8.500 11z'),
  heartFill: solid('M12 20C6 15.500 3.500 12.500 3.500 9a4.500 4.500 0 0 1 8.500-2 4.500 4.500 0 0 1 8.500 2c0 3.500-2.500 6.500-8.500 11z'),
  star: line('m12 4 2.400 5 5.400.700-4 3.800 1 5.400L12 16.300l-4.800 2.600 1-5.400-4-3.800 5.400-.700z'),
  clock: ring(12, 12, 8.500) + line('M12 7.500V12l3 2'),
  moon: line('M20 14.500A8.500 8.500 0 0 1 9.500 4a8.500 8.500 0 1 0 10.500 10.500z'),
  more: ring(5, 12, 1.200) + ring(12, 12, 1.200) + ring(19, 12, 1.200),
  mini: line('M4 5h16v14H4z') + solid('M12 12h6v5h-6z'),
  expand: line('M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7'),
  alert: line('M12 4.500 21 19.500H3zM12 10v4m0 3v.100'),
};

export function icon(name) {
  return `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
}

export function hydrateIcons(root = document) {
  root.querySelectorAll('[data-icon]').forEach(el => {
    el.outerHTML = icon(el.dataset.icon);
  });
}
