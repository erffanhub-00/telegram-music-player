import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractTrack,
  channelSourceKey,
  parseTelegramPostLink,
  parseChannelRef,
  parseLatestPostId,
  normalizeText,
  similarityScore,
  sourceIdentities,
  SUSPECTED_THRESHOLD,
  MAX_STREAM_BYTES,
} from '../src/tracks.js';

const audioMessage = (overrides = {}) => ({
  message_id: 42,
  chat: { id: -100123 },
  audio: {
    file_id: 'file-1',
    file_unique_id: 'unique-1',
    title: 'Song',
    performer: 'Singer',
    duration: 210,
    file_size: 5_000_000,
    mime_type: 'audio/mpeg',
    file_name: 'song.mp3',
    thumbnail: { file_id: 'thumb-1' },
    ...overrides,
  },
});

test('normal song under the limit is visible', () => {
  const track = extractTrack(audioMessage(), '-100123:42');
  assert.equal(track.hidden, 0);
  assert.equal(track.hidden_reason, null);
  assert.equal(track.title, 'Song');
  assert.equal(track.thumb_file_id, 'thumb-1');
});

test('song over 20 MB is hidden, not shown', () => {
  const track = extractTrack(audioMessage({ file_size: MAX_STREAM_BYTES + 1 }), '-100123:43');
  assert.equal(track.hidden, 1);
  assert.equal(track.hidden_reason, 'too_large');
});

test('song exactly at the limit is visible', () => {
  const track = extractTrack(audioMessage({ file_size: MAX_STREAM_BYTES }), '-100123:44');
  assert.equal(track.hidden, 0);
});

test('song with unknown size is hidden rather than shown unplayable', () => {
  const track = extractTrack(audioMessage({ file_size: undefined }), '-100123:45');
  assert.equal(track.hidden, 1);
  assert.equal(track.hidden_reason, 'unknown_size');
});

test('mp3 sent as a document is still a track', () => {
  const message = {
    message_id: 7,
    chat: { id: -100123 },
    document: {
      file_id: 'file-2',
      file_size: 4_000_000,
      mime_type: 'audio/mpeg',
      file_name: 'my-song.mp3',
    },
  };
  const track = extractTrack(message, '-100123:7');
  assert.equal(track.hidden, 0);
  assert.equal(track.title, 'my song');
});

test('non-audio messages are ignored', () => {
  assert.equal(extractTrack({ message_id: 1, chat: { id: 1 }, text: 'hi' }, 'x:1'), null);
  assert.equal(
    extractTrack(
      { message_id: 2, chat: { id: 1 }, document: { file_id: 'f', file_name: 'a.zip', file_size: 10 } },
      'x:2',
    ),
    null,
  );
});

test('source keys dedupe channel posts and forwards of the same post', () => {
  const post = audioMessage();
  assert.equal(channelSourceKey(post), '-100123:42');
});

test('parses public and private Telegram post links', () => {
  assert.deepEqual(parseTelegramPostLink('https://t.me/somechannel/123'), {
    chat_id: '@somechannel',
    message_id: 123,
  });
  assert.deepEqual(parseTelegramPostLink('check https://t.me/c/1234567890/45 please'), {
    chat_id: '-1001234567890',
    message_id: 45,
  });
  assert.equal(parseTelegramPostLink('https://example.com/song/1'), null);
  assert.equal(parseTelegramPostLink('no link here'), null);
});

test('normalizeText flattens Persian/Arabic variants and filler words', () => {
  assert.equal(normalizeText('يك آهنگ (Official Audio)'), normalizeText('یک آهنگ'));
  assert.equal(normalizeText('Song  Name!!'), 'song name');
});

test('same song from two channels as different files is suspected', () => {
  const fromChannelA = { title: 'Delbar', performer: 'Singer', duration: 214, file_size: 5_100_000 };
  const fromChannelB = { title: 'delbar (official audio)', performer: 'Singer', duration: 215, file_size: 7_900_000 };
  assert.ok(similarityScore(fromChannelA, fromChannelB) >= SUSPECTED_THRESHOLD);
});

test('different songs are not suspected', () => {
  const a = { title: 'Delbar', performer: 'Singer', duration: 214, file_size: 5_100_000 };
  const b = { title: 'Another Song', performer: 'Other', duration: 180, file_size: 4_000_000 };
  assert.ok(similarityScore(a, b) < SUSPECTED_THRESHOLD);
});

test('same title by a different artist is suspected, so the user decides', () => {
  const a = { title: 'Delbar', performer: 'Singer One', duration: 214, file_size: 5_100_000 };
  const b = { title: 'Delbar', performer: 'Singer Two', duration: 240, file_size: 6_000_000 };
  assert.ok(similarityScore(a, b) >= SUSPECTED_THRESHOLD);
});

test('sourceIdentities returns numeric and username aliases', () => {
  const message = {
    forward_origin: {
      type: 'channel',
      chat: { id: -100999, username: 'MusicChan' },
      message_id: 12,
    },
  };
  assert.deepEqual(sourceIdentities(message), ['-100999:12', '@musicchan:12']);
  assert.deepEqual(sourceIdentities({}), []);
});

test('parses channel references for whole-channel import', () => {
  assert.deepEqual(parseChannelRef('@MusicChan'), { chat_id: '@musicchan', username: 'musicchan' });
  assert.deepEqual(parseChannelRef('https://t.me/MusicChan'), { chat_id: '@musicchan', username: 'musicchan' });
  assert.deepEqual(parseChannelRef('/import t.me/musicchan'), { chat_id: '@musicchan', username: 'musicchan' });
  assert.deepEqual(parseChannelRef('https://t.me/c/1234567890'), { chat_id: '-1001234567890', username: null });
  assert.deepEqual(parseChannelRef('-1001234567890'), { chat_id: '-1001234567890', username: null });
  assert.equal(parseChannelRef('https://t.me/musicchan/123'), null);
  assert.equal(parseChannelRef('https://t.me/+AbCdEfGh'), null);
});

test('finds the latest post id in a channel preview page', () => {
  const html = '<div data-post="musicchan/41"></div><div data-post="musicchan/57"></div>' +
    '<div data-post="otherchan/999"></div>';
  assert.equal(parseLatestPostId(html, 'musicchan'), 57);
  assert.equal(parseLatestPostId(html, 'missingchan'), null);
});

test('document claiming a non-audio type is not streamed as that type', () => {
  const track = extractTrack({
    message_id: 8, chat: { id: -100123 },
    document: {
      file_id: 'f', file_unique_id: 'u', file_size: 1000,
      mime_type: 'text/html', file_name: 'song.mp3',
    },
  }, '-100123:8');
  assert.equal(track.mime_type, 'audio/mpeg');
});

test('untitled songs are not suspected duplicates of each other', () => {
  const a = { title: 'Untitled', performer: null, duration: 200, file_size: 5_000_000 };
  const b = { title: 'Untitled', performer: null, duration: 200, file_size: 5_000_000 };
  assert.ok(similarityScore(a, b) < SUSPECTED_THRESHOLD);
});

test('parses preview post links and lowercases the username', () => {
  assert.deepEqual(parseTelegramPostLink('https://t.me/s/MusicChan/77'), {
    chat_id: '@musicchan',
    message_id: 77,
  });
  assert.equal(parseTelegramPostLink('https://nott.me/musicchan/77'), null);
});
