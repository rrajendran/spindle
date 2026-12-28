// The playhead styles drawn on a canvas behind the seek slider.
const BUCKETS = 600;
const cache = new Map();

/** Every choice in Settings; "slider" is the plain range input and draws nothing here. */
export const SEEK_STYLES = [
  ['waveform', 'Waveform'],
  ['bars', 'Mirrored bars'],
  ['wave', 'Smooth wave'],
  ['heatmap', 'Heatmap'],
  ['squiggle', 'Squiggle'],
  ['dots', 'Dots'],
  ['slider', 'Slider'],
];

function themeColours() {
  const css = getComputedStyle(document.body);
  return {
    played: css.getPropertyValue('--accent').trim() || '#ff2d55',
    rest: `rgb(${css.getPropertyValue('--line').trim() || '128 128 128'} / .35)`,
  };
}

/** Sizes the canvas to its box for this screen and clears it. Null while it is hidden. */
function prepare(canvas) {
  const { width, height } = canvas.getBoundingClientRect();
  if (!width) return null;
  const scale = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(width * scale) || canvas.height !== Math.round(height * scale)) {
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.clearRect(0, 0, width, height);
  return { ctx, width, height };
}

// A made-up song for the previews in Settings.
const sample = {
  peaks: Float32Array.from({ length: BUCKETS }, (_, i) =>
    0.25 + 0.75 * Math.abs(Math.sin(i / 37) * Math.cos(i / 91))),
  tones: Float32Array.from({ length: BUCKETS }, (_, i) => 0.5 + 0.5 * Math.sin(i / 60)),
};

/** Draws a style as it looks part-way through a song. */
export function drawPreview(style, canvas, time) {
  const box = prepare(canvas);
  if (!box) return;
  const { ctx, width, height } = box;
  const paint = { ...themeColours(), progress: 0.45, data: sample, phase: time / 130 };
  if (PAINTERS[style]) {
    PAINTERS[style](ctx, width, height, paint);
    return;
  }
  // The plain slider is an input, so its preview is drawn by hand.
  ctx.fillStyle = paint.rest;
  ctx.fillRect(0, height / 2 - 2, width, 4);
  ctx.fillStyle = paint.played;
  ctx.fillRect(0, height / 2 - 2, width * paint.progress, 4);
  ctx.beginPath();
  ctx.arc(width * paint.progress, height / 2, 6, 0, Math.PI * 2);
  ctx.fill();
}

export function createWaveform(canvas) {
  let data = null; // { peaks, tones }
  let progress = 0;
  let current = null;
  let style = 'waveform';
  let playing = false;
  let frame = 0;
  let phase = 0;

  function draw() {
    if (style === 'slider' || (style !== 'squiggle' && !data)) return;
    const box = prepare(canvas);
    if (!box) return;
    PAINTERS[style](box.ctx, box.width, box.height, { ...themeColours(), progress, data, phase });
  }

  // Only the squiggle moves between progress updates.
  function animate() {
    cancelAnimationFrame(frame);
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (style !== 'squiggle' || !playing || still) return;
    const step = () => {
      phase += 0.12;
      draw();
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
  }

  new ResizeObserver(draw).observe(canvas);
  // Redraw in the new colours when the theme changes.
  const themed = new MutationObserver(draw);
  themed.observe(document.documentElement, { attributes: true });
  themed.observe(document.body, { attributes: true });

  return {
    draw,
    setStyle(value) {
      style = PAINTERS[value] || value === 'slider' ? value : 'waveform';
      draw();
      animate();
      return style;
    },
    setPlaying(value) {
      playing = value;
      animate();
    },
    setProgress(value) {
      progress = value;
      draw();
    },
    /** Resolves to false when the file cannot be read, so the caller can show the plain slider. */
    async load(src) {
      if (current !== src) progress = 0;
      current = src;
      // Flat shape until the file has been decoded.
      data = cache.get(src) || { peaks: new Float32Array(BUCKETS), tones: new Float32Array(BUCKETS) };
      draw();
      if (cache.has(src)) return true;
      try {
        const found = await analyse(src);
        cache.set(src, found);
        if (current === src) {
          data = found;
          draw();
        }
        return true;
      } catch (err) {
        console.warn('No waveform:', err);
        return current !== src;
      }
    },
  };
}

/** A song's average and highest level, for volume levelling. */
export async function measure(src) {
  if (!cache.has(src)) cache.set(src, await analyse(src));
  return cache.get(src);
}

/** The loudest level among the buckets that fall in slot `i` of `count`. */
function level(values, i, count) {
  const from = Math.floor((i / count) * values.length);
  const to = Math.max(from + 1, Math.floor(((i + 1) / count) * values.length));
  let top = 0;
  for (let j = from; j < to; j++) top = Math.max(top, values[j]);
  return top;
}

/** Upright bars, centred: `gap` includes the bar itself. */
function bars(ctx, width, height, { data, progress, played, rest }, size, gap, colour) {
  const count = Math.max(1, Math.floor(width / gap));
  for (let i = 0; i < count; i++) {
    const h = Math.max(size, level(data.peaks, i, count) * height);
    const done = i / count < progress;
    ctx.fillStyle = colour ? colour(i, count) : done ? played : rest;
    ctx.globalAlpha = colour && !done ? 0.35 : 1;
    ctx.beginPath();
    if (size > 2 && ctx.roundRect) ctx.roundRect(i * gap, (height - h) / 2, size, h, size / 2);
    else ctx.rect(i * gap, (height - h) / 2, size, h);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

const PAINTERS = {
  waveform: (ctx, width, height, paint) => bars(ctx, width, height, paint, 2, 3),

  bars: (ctx, width, height, paint) => bars(ctx, width, height, paint, 5, 8),

  // Red for bass through to blue for treble.
  heatmap: (ctx, width, height, paint) => bars(ctx, width, height, paint, 2, 3,
    (i, count) => `hsl(${Math.round(level(paint.data.tones, i, count) * 240)} 85% 60%)`),

  wave(ctx, width, height, { data, progress, played, rest }) {
    const points = Math.max(2, Math.floor(width / 8));
    const half = Array.from({ length: points + 1 }, (_, i) =>
      Math.max(1, level(data.peaks, Math.min(i, points - 1), points) * height / 2));
    const shape = new Path2D();
    const edge = (order, side) => {
      for (const i of order) {
        const x = (i / points) * width;
        const nextX = ((i + (side < 0 ? 1 : -1)) / points) * width;
        const next = half[i + (side < 0 ? 1 : -1)] ?? half[i];
        shape.quadraticCurveTo(x, height / 2 + side * half[i], (x + nextX) / 2, height / 2 + side * (half[i] + next) / 2);
      }
    };
    shape.moveTo(0, height / 2);
    edge(half.keys(), -1);
    edge([...half.keys()].reverse(), 1);
    shape.closePath();
    ctx.fillStyle = rest;
    ctx.fill(shape);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, width * progress, height);
    ctx.clip();
    ctx.fillStyle = played;
    ctx.fill(shape);
    ctx.restore();
  },

  squiggle(ctx, width, height, { progress, played, rest, phase }) {
    const head = Math.max(2, Math.min(width - 2, width * progress));
    const middle = height / 2;
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.strokeStyle = rest;
    ctx.beginPath();
    ctx.moveTo(head, middle);
    ctx.lineTo(width - 2, middle);
    ctx.stroke();
    ctx.strokeStyle = played;
    ctx.beginPath();
    for (let x = 2; x <= head; x++) {
      const y = middle + Math.sin(x / 5 - phase) * 4;
      if (x === 2) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.fillStyle = played;
    ctx.fillRect(head - 2, middle - 9, 4, 18);
  },

  dots(ctx, width, height, { data, progress, played, rest }) {
    const gap = 6;
    const columns = Math.max(1, Math.floor(width / gap));
    const rows = Math.floor(height / gap);
    for (let i = 0; i < columns; i++) {
      const lit = Math.max(1, Math.round(level(data.peaks, i, columns) * rows));
      ctx.fillStyle = i / columns < progress ? played : rest;
      for (let row = 0; row < lit; row++) {
        ctx.beginPath();
        ctx.arc(i * gap + 2, (height - lit * gap) / 2 + row * gap + gap / 2, 2, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  },
};

async function analyse(src) {
  const response = await fetch(src);
  if (!response.ok) throw new Error(`${response.status}`);
  const decoder = new OfflineAudioContext(1, 1, 44100);
  const audio = await decoder.decodeAudioData(await response.arrayBuffer());
  const samples = audio.getChannelData(0);
  const size = Math.max(1, Math.floor(samples.length / BUCKETS));
  const peaks = new Float32Array(BUCKETS);
  const tones = new Float32Array(BUCKETS);
  let loudest = 0;
  let energy = 0;
  let top = 0;
  for (let i = 0; i < BUCKETS; i++) {
    // Average level reads better than the raw peak, which is flat on loud masters.
    let sum = 0;
    let change = 0;
    for (let j = i * size; j < (i + 1) * size; j++) {
      const value = samples[j] || 0;
      sum += value ** 2;
      top = Math.max(top, Math.abs(value));
      change += (value - (samples[j - 1] || 0)) ** 2;
    }
    peaks[i] = Math.sqrt(sum / size);
    energy += sum;
    // How fast the signal changes for its level: low for bass, high for treble.
    tones[i] = sum ? Math.sqrt(change / sum) : 0;
    loudest = Math.max(loudest, peaks[i]);
  }
  return {
    peaks: peaks.map(p => (loudest ? p / loudest : 0)),
    tones: spread(tones),
    rms: Math.sqrt(energy / (size * BUCKETS)),
    peak: top,
  };
}

/** Stretches the song's own range over 0..1, so the colours differ within it. */
function spread(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const low = sorted[Math.floor(sorted.length * 0.05)];
  const high = sorted[Math.floor(sorted.length * 0.95)];
  return values.map(v => (high > low ? Math.min(1, Math.max(0, (v - low) / (high - low))) : 0.5));
}
