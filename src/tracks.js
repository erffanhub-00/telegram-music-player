// Pure track-extraction logic. Kept separate from the Worker so it can be tested.
//
// Telegram's hosted Bot API can only download files up to 20 MB via getFile.
// Anything larger cannot be streamed by the player, so it is stored as
// hidden (hidden = 1, hidden_reason = 'too_large') and never shown in the UI.
// 20,000,000 bytes is used as a safe threshold under the documented limit.
export const MAX_STREAM_BYTES = 20_000_000;

const AUDIO_EXTENSIONS = ['.mp3', '.m4a', '.ogg', '.oga', '.opus', '.flac', '.wav', '.aac'];

function isAudioDocument(doc) {
  if (!doc) return false;
  if (doc.mime_type && doc.mime_type.startsWith('audio/')) return true;
  const name = (doc.file_name || '').toLowerCase();
  return AUDIO_EXTENSIONS.some((ext) => name.endsWith(ext));
}

function titleFromFileName(fileName) {
  if (!fileName) return null;
  return fileName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() || null;
}

// Extract a track row from a Telegram Message, or return null when the
// message carries no playable audio. `sourceKey` uniquely identifies the
// original post so re-indexing the same song updates instead of duplicating.
export function extractTrack(message, sourceKey) {
  if (!message) return null;
  const audio = message.audio || (isAudioDocument(message.document) ? message.document : null);
  if (!audio || !audio.file_id) return null;

  const fileSize = typeof audio.file_size === 'number' ? audio.file_size : null;
  const tooLarge = fileSize === null || fileSize > MAX_STREAM_BYTES;

  return {
    source_key: sourceKey,
    channel_message_id: message.message_id ?? null,
    file_id: audio.file_id,
    file_unique_id: audio.file_unique_id || null,
    title: audio.title || titleFromFileName(audio.file_name) || 'Untitled',
    performer: audio.performer || null,
    duration: typeof audio.duration === 'number' ? audio.duration : null,
    file_size: fileSize,
    mime_type: audio.mime_type || 'audio/mpeg',
    file_name: audio.file_name || null,
    caption: message.caption || null,
    thumb_file_id: audio.thumbnail?.file_id || audio.thumb?.file_id || null,
    hidden: tooLarge ? 1 : 0,
    hidden_reason: tooLarge ? (fileSize === null ? 'unknown_size' : 'too_large') : null,
  };
}

// Source key for a post that arrived as channel_post / edited_channel_post.
export function channelSourceKey(message) {
  return `${message.chat.id}:${message.message_id}`;
}

// Source key for audio the owner forwards to the bot by hand (backfill).
// When the forward origin is a channel post, key it by that post so it
// dedupes with the automatic channel indexing.
export function forwardSourceKey(message) {
  const origin = message.forward_origin;
  if (origin?.type === 'channel' && origin.chat?.id && origin.message_id) {
    return `${origin.chat.id}:${origin.message_id}`;
  }
  return `forward:${message.chat.id}:${message.message_id}`;
}

// Parse a Telegram post link the owner sends to the bot, e.g.
// https://t.me/somechannel/123  or  https://t.me/c/1234567890/123
// Returns { chat_id, message_id } for copyMessage, or null.
export function parseTelegramPostLink(text) {
  if (!text) return null;
  const match = String(text).match(
    /(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(?:c\/(\d+)|([A-Za-z][A-Za-z0-9_]{4,}))\/(\d+)/,
  );
  if (!match) return null;
  const [, privateId, username, messageId] = match;
  return {
    chat_id: privateId ? `-100${privateId}` : `@${username}`,
    message_id: Number(messageId),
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
    .replace(/ي/g, 'ی')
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

export function similarityScore(a, b) {
  const titleA = normalizeText(a.title);
  const titleB = normalizeText(b.title);
  const performerA = normalizeText(a.performer);
  const performerB = normalizeText(b.performer);
  const sameTitle = titleA && titleA === titleB;
  const samePerformer = performerA && performerA === performerB;
  const durationDiff =
    typeof a.duration === 'number' && typeof b.duration === 'number'
      ? Math.abs(a.duration - b.duration)
      : null;
  const sameDuration = durationDiff !== null && durationDiff <= 2;
  const sameSize =
    a.file_size && b.file_size
      ? Math.abs(a.file_size - b.file_size) / Math.max(a.file_size, b.file_size) <= 0.01
      : false;

  if (sameTitle && samePerformer && sameDuration) return 100;
  if (sameTitle && sameDuration) return 85;
  if (sameTitle && samePerformer) return 75;
  if (tokenOverlap(titleA, titleB) >= 0.8 && sameDuration && sameSize) return 80;
  if (sameTitle) return 60;
  return 0;
}

// Identity of the original post a forwarded message came from, when Telegram
// provides it. Returns every alias we know (numeric id and @username) so the
// same post arriving via forward and via link is recognised as one source.
export function sourceIdentities(message) {
  const origin = message?.forward_origin;
  if (origin?.type !== 'channel' || !origin.chat?.id || !origin.message_id) return [];
  const ids = [`${origin.chat.id}:${origin.message_id}`];
  if (origin.chat.username) ids.push(`@${origin.chat.username.toLowerCase()}:${origin.message_id}`);
  return ids;
}

// Parse a channel reference the owner sends to import a whole channel:
// "@channel", "https://t.me/channel", or "https://t.me/c/1234567890".
// Post links (with a message id) and invite links return null here.
export function parseChannelRef(text) {
  if (!text) return null;
  const value = String(text).trim().replace(/^\/import\s+/i, '');
  if (/^-100\d+$/.test(value)) return { chat_id: value, username: null };
  const privateMatch = value.match(/^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/c\/(\d+)\/?$/i);
  if (privateMatch) return { chat_id: `-100${privateMatch[1]}`, username: null };
  const publicMatch = value.match(
    /^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/([A-Za-z][A-Za-z0-9_]{4,})\/?$/i,
  );
  if (publicMatch) {
    const username = publicMatch[1].toLowerCase();
    return { chat_id: `@${username}`, username };
  }
  const atMatch = value.match(/^@([A-Za-z][A-Za-z0-9_]{4,})$/);
  if (atMatch) {
    const username = atMatch[1].toLowerCase();
    return { chat_id: `@${username}`, username };
  }
  return null;
}

// Latest post id from a public channel's web preview page (t.me/s/<channel>),
// which marks each post with data-post="<channel>/<id>".
export function parseLatestPostId(html, username) {
  if (!html || !username) return null;
  const pattern = new RegExp(`data-post="${username}/(\\d+)"`, 'gi');
  let latest = null;
  for (const match of String(html).matchAll(pattern)) {
    const id = Number(match[1]);
    if (latest === null || id > latest) latest = id;
  }
  return latest;
}
