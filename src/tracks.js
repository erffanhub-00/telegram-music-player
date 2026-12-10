// Pure track-extraction logic. Kept separate from the Worker so it can be tested.
//
// Telegram's hosted Bot API can only download files up to 20 MB via getFile.
// Anything larger cannot be streamed by the player, so it is stored as
// hidden (hidden = 1, hidden_reason = 'too_large') and never shown in the UI.
// 20,000,000 bytes is used as a safe threshold under the documented limit.
export const MAX_STREAM_BYTES = 20_000_000;

const AUDIO_EXTENSIONS = ['.mp3', '.m4a', '.ogg', '.oga', '.opus', '.flac', '.wav', '.aac', '.webm'];
// Allowlist, not "audio/*": a document claiming e.g. audio/html-ish or an
// exotic subtype must never be streamed back with that Content-Type from
// the player origin. Parameters ("; codecs=...") are stripped.
const AUDIO_MIME_TYPES = new Set([
  'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/x-m4a', 'audio/m4a',
  'audio/ogg', 'audio/opus', 'audio/flac', 'audio/x-flac', 'audio/wav',
  'audio/x-wav', 'audio/wave', 'audio/aac', 'audio/x-aac', 'audio/webm',
]);
const MIME_BY_EXTENSION = {
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg', '.opus': 'audio/opus', '.flac': 'audio/flac',
  '.wav': 'audio/wav', '.aac': 'audio/aac', '.webm': 'audio/webm',
};
function cleanMimeType(value) {
  if (typeof value !== 'string') return null;
  const mime = value.split(';')[0].trim().toLowerCase();
  return AUDIO_MIME_TYPES.has(mime) ? mime : null;
}
function mimeFromFileName(fileName) {
  if (typeof fileName !== 'string') return null;
  const name = fileName.toLowerCase();
  const ext = AUDIO_EXTENSIONS.find((e) => name.endsWith(e));
  return ext ? MIME_BY_EXTENSION[ext] : null;
}
function cleanString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function isAudioDocument(doc) {
  if (!doc || typeof doc !== 'object') return false;
  if (cleanMimeType(doc.mime_type)) return true;
  return mimeFromFileName(doc.file_name) !== null;
}

function titleFromFileName(fileName) {
  if (typeof fileName !== 'string' || !fileName) return null;
  return fileName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() || null;
}

// Extract a track row from a Telegram Message, or return null when the
// message carries no playable audio. `sourceKey` uniquely identifies the
// original post so re-indexing the same song updates instead of duplicating.
export function extractTrack(message, sourceKey) {
  if (!message) return null;
  const audio = message.audio || (isAudioDocument(message.document) ? message.document : null);
  if (!audio || !audio.file_id) return null;

  // Zero-byte "audio" is not playable; treat it like an unknown size.
  const fileSize = Number.isFinite(audio.file_size) && audio.file_size > 0
    ? Math.floor(audio.file_size) : null;
  const tooLarge = fileSize === null || fileSize > MAX_STREAM_BYTES;

  return {
    source_key: sourceKey,
    channel_message_id: message.message_id ?? null,
    file_id: audio.file_id,
    file_unique_id: audio.file_unique_id || null,
    title: cleanString(audio.title) || titleFromFileName(audio.file_name) || 'Untitled',
    performer: cleanString(audio.performer),
    duration: Number.isFinite(audio.duration) && audio.duration > 0
      ? Math.floor(audio.duration) : null,
    file_size: fileSize,
    // Never trust a document's declared type: an .mp3-named file claiming
    // text/html would otherwise be streamed as HTML from the player origin.
    mime_type: cleanMimeType(audio.mime_type) || mimeFromFileName(audio.file_name) || 'audio/mpeg',
    file_name: cleanString(audio.file_name),
    caption: cleanString(message.caption),
    thumb_file_id: audio.thumbnail?.file_id || audio.thumb?.file_id || null,
    hidden: tooLarge ? 1 : 0,
    hidden_reason: tooLarge ? (fileSize === null ? 'unknown_size' : 'too_large') : null,
  };
}

// Source key for a post that arrived as channel_post / edited_channel_post.
export function channelSourceKey(message) {
  if (!message?.chat?.id || !message.message_id) return null;
  return `${message.chat.id}:${message.message_id}`;
}

const RESERVED_TME_PATHS = new Set([
  's', 'c', 'joinchat', 'share', 'addstickers', 'addemoji', 'addtheme',
  'proxy', 'socks', 'login', 'iv', 'setlanguage', 'confirmphone',
]);

// Parse a Telegram post link the owner sends to the bot, e.g.
// https://t.me/somechannel/123  or  https://t.me/c/1234567890/123
// Returns { chat_id, message_id }, or null.
export function parseTelegramPostLink(text) {
  if (!text) return null;
  // The id must end the path segment: "/123abc" or "/123/extra" is not a
  // post link. A query/fragment ("?comment=..") or a trailing slash is fine.
  const match = String(text).match(
    /(?:^|[^A-Za-z0-9_.])(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(?:s\/)?(?:c\/(\d{1,15})|([A-Za-z][A-Za-z0-9_]{4,31}))\/(\d{1,15})(?:\/?(?:[?#][^\s]*)?)?(?=$|[\s<>"')\].,;:!?])/i,
  );
  if (!match) return null;
  const [, privateId, username, messageIdRaw] = match;
  const messageId = Number(messageIdRaw);
  if (!Number.isSafeInteger(messageId) || messageId <= 0) return null;
  if (privateId && (!Number.isSafeInteger(Number(privateId)) || Number(privateId) <= 0)) return null;
  if (username && RESERVED_TME_PATHS.has(username.toLowerCase())) return null;
  return {
    chat_id: privateId ? `-100${privateId}` : `@${username.toLowerCase()}`,
    message_id: messageId,
  };
}

// ---------- Duplicate detection helpers ----------

// Normalize titles/performers for comparison: case, Arabic/Persian letter
// variants, diacritics, punctuation and filler words are all flattened, so
// the same song forwarded from two different channels still matches even
// when the files themselves are different encodes.
export function normalizeText(value) {
  if (!value) return '';
  return String(value)
    .toLowerCase()
    .replace(/[يى]/g, 'ی')
    .replace(/ك/g, 'ک')
    .replace(/ة/g, 'ه')
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/\b(feat|ft|featuring|official|audio|video|lyrics?|mp3|hd|hq)\b/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function tokenOverlap(a, b) {
  const ta = new Set(a.split(' ').filter(Boolean));
  const tb = new Set(b.split(' ').filter(Boolean));
  if (!ta.size || !tb.size) return 0;
  let shared = 0;
  for (const token of ta) if (tb.has(token)) shared++;
  return shared / Math.max(ta.size, tb.size);
}

// Score how likely two tracks are the same song. Exact-file duplicates are
// caught separately by file_unique_id; this layer catches the same song
// arriving as a different file (e.g. forwarded from two different channels).
// Score >= SUSPECTED_THRESHOLD means: do not add automatically, ask the user.
export const SUSPECTED_THRESHOLD = 60;

const GENERIC_TITLES = new Set([
  'untitled', 'intro', 'outro', 'track', 'song', 'audio', 'music',
  'voice', 'recording', 'interlude', 'skit',
]);

export function similarityScore(a, b) {
  if (!a || !b) return 0;
  const titleA = normalizeText(a.title);
  const titleB = normalizeText(b.title);
  const performerA = normalizeText(a.performer);
  const performerB = normalizeText(b.performer);
  if (!titleA || !titleB) return 0;
  const generic = GENERIC_TITLES.has(titleA) || GENERIC_TITLES.has(titleB) ||
    /^track \d+$/.test(titleA) || /^track \d+$/.test(titleB);
  const sameTitle = !generic && titleA === titleB;
  const samePerformer = performerA !== '' && performerA === performerB;
  const performerOverlap = performerA !== '' && performerB !== '' &&
    tokenOverlap(performerA, performerB) >= 0.5;
  const durationDiff =
    typeof a.duration === 'number' && typeof b.duration === 'number' &&
    a.duration > 0 && b.duration > 0
      ? Math.abs(a.duration - b.duration)
      : null;
  const sameDuration = durationDiff !== null && durationDiff <= 2;
  const nearDuration = durationDiff !== null && durationDiff <= 5;
  // Clearly different lengths (live vs studio, extended mix) are different
  // recordings unless the files themselves are near-identical in size.
  const farDuration = durationDiff !== null && durationDiff > 30;
  const sameSize =
    a.file_size > 0 && b.file_size > 0
      ? Math.abs(a.file_size - b.file_size) / Math.max(a.file_size, b.file_size) <= 0.01
      : false;
  const titleOverlap = generic ? 0 : tokenOverlap(titleA, titleB);
  const titleContained = !generic && titleA.length >= 4 && titleB.length >= 4 &&
    ((' ' + titleA + ' ').includes(' ' + titleB + ' ') ||
     (' ' + titleB + ' ').includes(' ' + titleA + ' '));

  if (sameTitle && samePerformer && sameDuration) return 100;
  if (sameTitle && sameDuration) return 85;
  if (titleOverlap >= 0.8 && nearDuration && (sameSize || samePerformer || performerOverlap)) return 80;
  if (titleContained && nearDuration && (samePerformer || performerOverlap)) return 75;
  if (sameTitle && samePerformer) return farDuration && !sameSize ? 45 : 75;
  if (sameTitle && performerOverlap && nearDuration) return 70;
  // Same (non-generic) title alone still asks the user, per product choice.
  if (sameTitle) return 60;
  if (generic && samePerformer && sameDuration && sameSize) return 65;
  return 0;
}

// Identity of the original post a forwarded message came from, when Telegram
// provides it. Returns every alias we know (numeric id and @username) so the
// same post arriving via forward and via link is recognised as one source.
export function sourceIdentities(message) {
  const origin = message?.forward_origin;
  if (origin?.type !== 'channel' || !origin.chat?.id || !origin.message_id) return [];
  const ids = [`${origin.chat.id}:${origin.message_id}`];
  if (typeof origin.chat.username === 'string' &&
      /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(origin.chat.username)) {
    ids.push(`@${origin.chat.username.toLowerCase()}:${origin.message_id}`);
  }
  return ids;
}

// Parse a channel reference the owner sends to import a whole channel:
// "@channel", "https://t.me/channel", or "https://t.me/c/1234567890".
// Post links (with a message id) and invite links return null here.
export function parseChannelRef(text) {
  if (!text) return null;
  const value = String(text).trim().replace(/^\/import\s+/i, '');
  if (/^-100\d{1,15}$/.test(value) && Number(value.slice(4)) > 0) {
    return { chat_id: value, username: null };
  }
  const privateMatch = value.match(/^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/c\/(\d{1,15})\/?$/i);
  if (privateMatch && Number(privateMatch[1]) > 0) {
    return { chat_id: `-100${privateMatch[1]}`, username: null };
  }
  const publicMatch = value.match(
    /^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/([A-Za-z][A-Za-z0-9_]{4,31})\/?$/i,
  );
  if (publicMatch && !RESERVED_TME_PATHS.has(publicMatch[1].toLowerCase())) {
    const username = publicMatch[1].toLowerCase();
    return { chat_id: `@${username}`, username };
  }
  const atMatch = value.match(/^@([A-Za-z][A-Za-z0-9_]{4,31})$/);
  if (atMatch && !RESERVED_TME_PATHS.has(atMatch[1].toLowerCase())) {
    const username = atMatch[1].toLowerCase();
    return { chat_id: `@${username}`, username };
  }
  return null;
}

// Latest post id from a public channel's web preview page (t.me/s/<channel>),
// which marks each post with data-post="<channel>/<id>".
export function parseLatestPostId(html, username) {
  if (!html || !username) return null;
  const escaped = String(username).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`data-post="${escaped}/(\\d+)"`, 'gi');
  let latest = null;
  for (const match of String(html).matchAll(pattern)) {
    const id = Number(match[1]);
    if (latest === null || id > latest) latest = id;
  }
  return latest;
}
