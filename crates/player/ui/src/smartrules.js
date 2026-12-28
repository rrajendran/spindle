// The conditions of a user's own smart playlist. No page or app calls here.

const text = (label, get) => ({ label, type: 'text', get });
const number = (label, get) => ({ label, type: 'number', get });
const days = since => (Date.now() / 1000 - since) / 86400;

// A tag read from the file, by the name the scanner stores it under.
const tag = (label, ...names) => text(label, t => names.map(n => t.tags?.[n]).find(Boolean));
const tagNumber = (label, ...names) => number(label, t => parseFloat(names.map(n => t.tags?.[n]).find(Boolean)));

// Saved playlists refer to these keys.
const GROUPS = {
  Tags: {
    title: text('Title', t => t.title),
    artist: text('Artist', t => t.artist),
    album: text('Album', t => t.album),
    album_artist: text('Album artist', t => t.album_artist),
    genre: text('Genre', t => t.genre),
    year: number('Year', t => t.year || 0),
    track_number: number('Track number', t => t.track_number || 0),
    disc_number: number('Disc number', t => t.disc_number || 0),
    composer: tag('Composer', 'Composer'),
    conductor: tag('Conductor', 'Conductor'),
    lyricist: tag('Lyricist', 'Lyricist'),
    remixer: tag('Remixer', 'Remixer'),
    original_artist: tag('Original artist', 'OriginalArtist'),
    performer: tag('Performer', 'Performer'),
    producer: tag('Producer', 'Producer'),
    arranger: tag('Arranger', 'Arranger'),
    grouping: tag('Grouping', 'ContentGroup'),
    subtitle: tag('Subtitle', 'TrackSubtitle'),
    comment: tag('Comment', 'Comment'),
    bpm: tagNumber('BPM', 'Bpm', 'IntegerBpm'),
    key: tag('Musical key', 'InitialKey'),
    mood: tag('Mood', 'Mood'),
    language: tag('Language', 'Language'),
    publisher: tag('Publisher / label', 'Publisher', 'Label'),
    copyright: tag('Copyright', 'CopyrightMessage'),
    isrc: tag('ISRC', 'Isrc'),
    release_date: tag('Release date', 'ReleaseDate', 'RecordingDate'),
    compilation: tag('Compilation', 'FlagCompilation'),
    encoded_by: tag('Encoded by', 'EncodedBy'),
    encoder: tag('Encoder', 'EncoderSoftware'),
  },
  File: {
    codec: text('Codec', t => t.format),
    bitrate: number('Bitrate (kbps)', t => t.bitrate || 0),
    sample_rate: number('Sample rate (Hz)', t => t.sample_rate || 0),
    minutes: number('Length (minutes)', t => (t.duration_secs || 0) / 60),
    size: number('File size (MB)', t => (t.file_size || 0) / 1048576),
    path: text('File path', t => t.path),
  },
  Library: {
    rating: number('Rating (stars)', (t, mark) => mark.rating),
    favorite: { label: 'Favorite', type: 'flag', get: (t, mark) => mark.favorite },
    plays: number('Times played', t => t.play_count || 0),
    added: number('Days since added', t => days(t.date_added || 0)),
    played: number('Days since played', t => (t.last_played ? days(t.last_played) : Infinity)),
  },
};

export const FIELDS = Object.assign({}, ...Object.values(GROUPS));

/** The field a rule names; `tag:NAME` is any other tag found in a file. */
export function fieldFor(key) {
  return key.startsWith('tag:') ? tag(key.slice(4), key.slice(4)) : FIELDS[key];
}

// Tags already listed above under a name of their own.
const LISTED = new Set(['TrackTitle', 'TrackArtist', 'AlbumTitle', 'AlbumArtist', 'Genre', 'Year', 'TrackNumber',
  'DiscNumber', 'Composer', 'Conductor', 'Lyricist', 'Remixer', 'OriginalArtist', 'Performer', 'Producer',
  'Arranger', 'ContentGroup', 'TrackSubtitle', 'Comment', 'Bpm', 'IntegerBpm', 'InitialKey', 'Mood', 'Language',
  'Publisher', 'Label', 'CopyrightMessage', 'Isrc', 'ReleaseDate', 'RecordingDate', 'FlagCompilation',
  'EncodedBy', 'EncoderSoftware']);

/** The dropdown's sections, as [heading, [[key, label]]], ending with any further tags in these files. */
export function fieldGroups(tracks, rules = []) {
  const groups = Object.entries(GROUPS).map(([name, fields]) => [name, Object.entries(fields).map(([k, f]) => [k, f.label])]);
  const names = new Set(tracks.flatMap(t => Object.keys(t.tags || {})).filter(n => !LISTED.has(n)));
  // A saved rule keeps its tag even if no file has it any more.
  for (const { field } of rules) if (field.startsWith('tag:')) names.add(field.slice(4));
  if (names.size) groups.push(['Other tags in your files', [...names].sort().map(n => [`tag:${n}`, n])]);
  return groups;
}

export const OPERATORS = {
  text: [['contains', 'contains'], ['is', 'is'], ['not', 'does not contain']],
  number: [['min', 'at least'], ['max', 'at most'], ['is', 'exactly']],
  flag: [['yes', 'is yes'], ['no', 'is no']],
};

function passes(rule, track, mark) {
  const field = fieldFor(rule.field);
  if (!field) return false;
  const value = field.get(track, mark);
  if (field.type === 'flag') return !!value === (rule.op === 'yes');
  if (field.type === 'text') {
    const have = (value || '').toLowerCase().trim();
    const want = String(rule.value ?? '').toLowerCase().trim();
    if (rule.op === 'is') return have === want;
    return have.includes(want) === (rule.op !== 'not');
  }
  const want = Number(rule.value);
  if (rule.op === 'min') return value >= want;
  if (rule.op === 'max') return value <= want;
  return Math.floor(value) === want;
}

/** The songs that meet all, or any, of the conditions. */
export function matching(tracks, { match = 'all', rules = [] } = {}, markOf) {
  if (!rules.length) return [];
  const test = match === 'any' ? 'some' : 'every';
  return tracks.filter(t => rules[test](rule => passes(rule, t, markOf(t.id))));
}
