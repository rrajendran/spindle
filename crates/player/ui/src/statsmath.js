// Monthly figures from the play history. No page or app calls here.

export const monthOf = seconds => {
  const d = new Date(seconds * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

function top(plays, keys) {
  const totals = new Map();
  for (const play of plays) {
    for (const [key, name, detail] of keys(play)) {
      const row = totals.get(key) || { name, detail, plays: 0, seconds: 0 };
      row.plays += 1;
      row.seconds += play.seconds;
      totals.set(key, row);
    }
  }
  return [...totals.values()].sort((a, b) => b.plays - a.plays || b.seconds - a.seconds).slice(0, 10);
}

/** Top songs and artists of one month ('2026-12'), and hours heard on each of its days. */
export function monthStats(plays, month) {
  const inMonth = plays.filter(p => monthOf(p.played_at) === month);
  const [year, number] = month.split('-').map(Number);
  const days = Array(new Date(year, number, 0).getDate()).fill(0);
  for (const p of inMonth) days[new Date(p.played_at * 1000).getDate() - 1] += p.seconds / 3600;
  return {
    plays: inMonth.length,
    hours: inMonth.reduce((sum, p) => sum + p.seconds, 0) / 3600,
    days,
    songs: top(inMonth, p => [[p.track_id, p.title, p.artist]]),
    // A song by several artists counts for each of them.
    artists: top(inMonth, p => (p.artist || '').split(',').map(a => a.trim()).filter(Boolean).map(a => [a.toLowerCase(), a, ''])),
  };
}
