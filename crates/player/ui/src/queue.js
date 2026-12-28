// What plays next: the queue, repeat and shuffle.

export const REPEAT = ['off', 'all', 'one'];

export function createQueue(state, changed) {
  const saved = JSON.parse(localStorage.getItem('spindle.modes') || '{}');
  const modes = { repeat: saved.repeat || 'off', shuffle: !!saved.shuffle };
  // The order before shuffling, to go back to when shuffle is turned off.
  let straight = [];

  const saveModes = () => localStorage.setItem('spindle.modes', JSON.stringify(modes));
  const mixed = list => {
    const out = [...list];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };

  return {
    modes,
    set(tracks, track) {
      straight = [...tracks];
      const at = Math.max(0, tracks.findIndex(t => t.id === track.id));
      if (modes.shuffle) {
        state.queue = [tracks[at], ...mixed(tracks.filter((_, i) => i !== at))];
        state.queueIndex = 0;
      } else {
        state.queue = [...tracks];
        state.queueIndex = at;
      }
      changed();
    },
    restore(tracks, index) {
      straight = [...tracks];
      state.queue = [...tracks];
      state.queueIndex = index;
      changed();
    },
    /** Where playback goes next, or null at the end. A finished song repeats in "one". */
    nextIndex(finished) {
      if (finished && modes.repeat === 'one' && state.queue[state.queueIndex]) return state.queueIndex;
      if (state.queueIndex < state.queue.length - 1) return state.queueIndex + 1;
      return modes.repeat === 'all' && state.queue.length ? 0 : null;
    },
    insert(tracks, next) {
      const at = next ? state.queueIndex + 1 : state.queue.length;
      state.queue.splice(at, 0, ...tracks);
      straight.push(...tracks);
      changed();
    },
    remove(index) {
      if (index === state.queueIndex) return;
      const [gone] = state.queue.splice(index, 1);
      if (index < state.queueIndex) state.queueIndex--;
      straight = straight.filter(t => t !== gone);
      changed();
    },
    /** Forgets everything after the song playing. */
    clear() {
      state.queue.splice(state.queueIndex + 1);
      changed();
    },
    move(from, to) {
      to = Math.max(0, Math.min(state.queue.length - 1, to));
      if (from === to) return;
      const playing = state.queue[state.queueIndex];
      const [track] = state.queue.splice(from, 1);
      state.queue.splice(to, 0, track);
      state.queueIndex = state.queue.indexOf(playing);
      changed();
    },
    toggleShuffle() {
      modes.shuffle = !modes.shuffle;
      const upcoming = state.queue.slice(state.queueIndex + 1);
      const order = new Map(straight.map((t, i) => [t.id, i]));
      state.queue.splice(state.queueIndex + 1, upcoming.length, ...(modes.shuffle
        ? mixed(upcoming)
        : upcoming.sort((a, b) => order.get(a.id) - order.get(b.id))));
      saveModes();
      changed();
    },
    cycleRepeat() {
      modes.repeat = REPEAT[(REPEAT.indexOf(modes.repeat) + 1) % REPEAT.length];
      saveModes();
      changed();
    },
  };
}
