// Telegram Music Player — a public web player for Telegram music channels.
//
// Least-hassle design: no MTProto session, no VPS. A bot that is admin in a
// channel indexes its songs in place via webhook and scheduled scans;
// nothing is copied between channels. Songs stay in Telegram; D1 only stores
// metadata. Tracks over the Bot API's 20 MB download limit are stored hidden
// and never shown or streamed. The player itself is public; channel
// management needs the admin secret / signed settings link, and only the
// owner can feed the bot.
//
// Secrets (wrangler secret put): BOT_TOKEN, WEBHOOK_SECRET, ADMIN_SECRET.
// Vars: OWNER_ID, DUMP_CHAT_ID.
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
} from './tracks.js';
import { PLAYER_HTML, MANIFEST, ICON_SVG, SERVICE_WORKER } from './pages.js';


export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/webhook' && request.method === 'POST') return handleWebhook(request, env);
      if (url.pathname === '/') return html(PLAYER_HTML);
      if (url.pathname === '/manifest.webmanifest') {
        return new Response(MANIFEST, { headers: { 'content-type': 'application/manifest+json', 'cache-control': 'public, max-age=86400' } });
      }
      if (url.pathname === '/icon.svg') {
        return new Response(ICON_SVG, { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=604800, immutable' } });
      }
      if (url.pathname === '/sw.js') {
        return new Response(SERVICE_WORKER, {
          headers: { 'content-type': 'application/javascript', 'cache-control': 'no-cache' },
        });
      }

      if (url.pathname === '/api/tracks') return listTracks(url, env, request);
      if (url.pathname === '/api/channels') return listChannels(env, false, request);
      if (url.pathname === '/api/stats') return stats(env, request);
      if (url.pathname.startsWith('/api/admin/')) {
        if (!(await isAdmin(request, env))) return json({ error: 'unauthorized' }, 401);
        if (url.pathname === '/api/admin/imports') return adminImports(env);
        if (url.pathname === '/api/admin/add-channel' && request.method === 'POST') {
          const body = await request.json().catch(() => ({}));
          const messages = [];
          await startChannelImport(env, String(body.channel || ''), async (text) => {
            messages.push(text);
            return { ok: true };
          }, Boolean(body.full));
          return json({ ok: true, message: messages.join('\n') });
        }
        if (url.pathname === '/api/admin/remove-channel' && request.method === 'POST') {
          const body = await request.json().catch(() => ({}));
          const chatId = String(body.channel || '').trim();
          if (!chatId) return json({ ok: false, message: 'No channel given.' }, 400);
          const known = await env.DB.prepare(
            'SELECT chat_id, username FROM channels WHERE chat_id = ? OR lower(username) = lower(?)',
          ).bind(chatId, chatId.replace(/^@/, '')).first().catch(() => null);
          const ids = [...new Set([chatId,
            chatId.startsWith('@') ? '@' + chatId.slice(1).toLowerCase() : null,
            known?.chat_id,
            known?.username ? '@' + known.username.toLowerCase() : null].filter(Boolean))];
          // Canonical songs being removed may have hidden duplicates in
          // other channels; promote one copy each so the song survives.
          const orphaned = [];
          for (const id of ids) {
            const { results } = await env.DB.prepare(
              "SELECT source_key FROM tracks WHERE source_key LIKE ? ESCAPE '\\'",
            ).bind(escapeLike(id) + ':%').all().catch(() => ({ results: [] }));
            orphaned.push(...results.map((r) => r.source_key));
          }
          for (const id of ids) {
            const prefix = escapeLike(id) + ':%';
            await env.DB.prepare("DELETE FROM tracks WHERE source_key LIKE ? ESCAPE '\\'")
              .bind(prefix).run();
            await env.DB.prepare("DELETE FROM ingest_sources WHERE source_key LIKE ? ESCAPE '\\'")
              .bind(prefix).run();
            await env.DB.prepare(
              "DELETE FROM pending_ingests WHERE from_chat_id = ? " +
                "OR source_keys LIKE ? ESCAPE '\\'",
            ).bind(id, '%"' + prefix).run();
            await env.DB.prepare('DELETE FROM channel_imports WHERE source_chat_id = ?')
              .bind(id).run();
            await env.DB.prepare('DELETE FROM channels WHERE chat_id = ?').bind(id).run();
          }
          for (const key of orphaned) await promoteDuplicate(env, key);
          return json({ ok: true, message: 'Channel removed from the player.' });
        }
        if (url.pathname === '/api/admin/approvals') {
          const { results } = await env.DB.prepare(
            `SELECT p.id, p.title, p.performer, p.duration, p.file_size, p.from_chat_id,
                    t.title AS existing_title, t.performer AS existing_performer,
                    t.duration AS existing_duration, t.file_size AS existing_size
             FROM pending_ingests p
             LEFT JOIN tracks t ON t.source_key = p.suspected_of
             WHERE p.status = 'awaiting_approval' AND p.expires_at > unixepoch() ORDER BY p.expires_at`,
          ).all();
          return json({ approvals: results });
        }
        if (url.pathname === '/api/admin/decide' && request.method === 'POST') {
          const body = await request.json().catch(() => ({}));
          const result = await decideApproval(env, String(body.id || ''), String(body.action || ''));
          return json(result, result.ok ? 200 : 400);
        }
        if (url.pathname === '/api/admin/channel-settings' && request.method === 'POST') {
          const body = await request.json().catch(() => ({}));
          const hours = [0, 1, 6, 12, 24].includes(Number(body.interval_hours))
            ? Number(body.interval_hours) : 6;
          const updated = await env.DB.prepare(
            'UPDATE channels SET scan_interval_hours = ? WHERE chat_id = ?',
          ).bind(hours, String(body.channel || '')).run();
          if (!updated.meta?.changes) {
            return json({ ok: false, message: 'Unknown channel.' }, 404);
          }
          return json({ ok: true, message: hours ? `Auto-scan every ${hours}h.` : 'Auto-scan off.' });
        }
        if (url.pathname === '/api/admin/delete-track' && request.method === 'POST') {
          const body = await request.json().catch(() => ({}));
          const delId = String(body.id || '');
          const existing = await env.DB.prepare(
            'SELECT hidden, hidden_reason FROM tracks WHERE source_key = ?',
          ).bind(delId).first().catch(() => null);
          if (!existing) return json({ ok: false, message: 'Unknown song.' }, 404);
          if (existing.hidden && existing.hidden_reason === 'removed') {
            // Already removed: do not promote another duplicate on a repeat
            // delete, or the same file would end up visible twice.
            return json({ ok: true, message: 'Song already removed.' });
          }
          await env.DB.prepare(
            "UPDATE tracks SET hidden = 1, hidden_reason = 'removed' WHERE source_key = ?",
          ).bind(delId).run();
          await promoteDuplicate(env, delId);
          return json({ ok: true, message: 'Song removed from the player.' });
        }
        if (url.pathname === '/api/admin/cancel-import' && request.method === 'POST') {
          const messages = [];
          await cancelImports(env, async (text) => { messages.push(text); return { ok: true }; });
          return json({ ok: true, message: messages.join('\n') });
        }
        return json({ error: 'not found' }, 404);
      }

      const streamMatch = url.pathname.match(/^\/(?:stream|download|cover)\/(.+)$/);
      if (streamMatch) {
        let id;
        try { id = decodeURIComponent(streamMatch[1]); }
        catch { return json({ error: 'bad request' }, 400); }
        if (url.pathname.startsWith('/stream/')) return streamTrack(request, env, id);
        if (url.pathname.startsWith('/download/')) return streamTrack(request, env, id, true);
        return streamCover(request, env, id);
      }

      return json({ error: 'not found' }, 404);
    } catch (err) {
      console.error(err);
      return json({ error: 'internal error' }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      // Fast path: ONE cheap query decides whether anything is due.
      // Idle minutes cost a single D1 read and zero writes (no lock churn).
      const due = await env.DB.prepare(
        `SELECT
           EXISTS(SELECT 1 FROM channel_imports WHERE status = 'active') AS imp,
           EXISTS(SELECT 1 FROM channels WHERE scan_interval_hours > 0 AND (
             (last_full_scan_at IS NOT NULL AND last_full_scan_at < unixepoch() - 86400) OR
             (last_checked_at IS NOT NULL
               AND last_checked_at < unixepoch() - scan_interval_hours * 3600))) AS rescan,
           EXISTS(SELECT 1 FROM bot_messages WHERE delete_at <= unixepoch()) AS cleanup,
           COALESCE((SELECT expires_at FROM bot_state WHERE key = 'last_verify'), 0)
             <= unixepoch() AS verify`,
      ).first().catch(() => null);
      if (!due) return;
      if (!due.imp && !due.rescan && !due.verify) {
        if (due.cleanup) await cleanupBotMessages(env);
        return;
      }
      // One cron run at a time: claim a 180s lock in bot_state so overlapping
      // triggers cannot process the same import batch twice.
      const token = randomId();
      const claimed = await env.DB.prepare(
        `INSERT INTO bot_state (key, value, expires_at)
         VALUES ('cron_lock', ?, unixepoch() + 180)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value,
           expires_at = excluded.expires_at
         WHERE bot_state.expires_at < unixepoch()`,
      ).bind(token).run().catch(() => null);
      if (!claimed?.meta?.changes) return;
      try {
        await processImportBatch(env);
        if (due.cleanup) await cleanupBotMessages(env);
      } finally {
        await env.DB.prepare("DELETE FROM bot_state WHERE key = 'cron_lock' AND value = ?")
          .bind(token).run().catch(() => {});
      }
    })());
  },
};

// ---------- Telegram ingestion ----------

async function handleWebhook(request, env) {
  const secret = request.headers.get('x-telegram-bot-api-secret-token') || '';
  if (!env.WEBHOOK_SECRET || !(await safeEqual(secret, env.WEBHOOK_SECRET))) {
    return json({ error: 'forbidden' }, 403);
  }

  const update = await request.json().catch(() => null);
  if (!update) return json({ ok: true });

  if (update.callback_query) {
    await handleCallback(env, update.callback_query, new URL(request.url).origin)
      .catch((err) => console.error(err));
    return json({ ok: true });
  }

  const edited = update.edited_channel_post;
  const post = update.channel_post || edited;
  if (post) { try {
    // Any channel where the bot is admin: index songs in place.
    await rememberChannel(env, post.chat);
    const track = extractTrack(post, channelSourceKey(post));
    if (edited) {
      // An edit updates the row in place; removing the audio hides it.
      if (track) await indexTrack(env, track, post.message_id);
      else {
        await env.DB.prepare(
          "UPDATE tracks SET hidden = 1, hidden_reason = 'unavailable' WHERE source_key = ?",
        ).bind(channelSourceKey(post)).run();
        await promoteDuplicate(env, channelSourceKey(post));
      }
    } else if (track) {
      // Same duplicate pipeline as scans/forwards, so a suspected duplicate
      // posted directly also waits for approval. Silent unless asking.
      const reply = (text, extra = {}) => text.startsWith('⚠️')
        ? telegram(env, 'sendMessage', { chat_id: env.OWNER_ID, text, ...extra })
        : Promise.resolve({ ok: true });
      await ingestCandidate(env, {
        track,
        sourceKeys: [channelSourceKey(post)],
        copyFrom: { chat_id: post.chat.id, message_id: post.message_id },
        reply,
      });
    }
    } catch (err) { console.error(err); }
    return json({ ok: true });
  }

  // Only the owner can feed the bot, so nobody else can post into the channel.

  const message = update.message;
  if (message && message.chat?.type === 'private' && env.OWNER_ID &&
      String(message.from?.id) === String(env.OWNER_ID)) {
    await handleOwnerMessage(env, message, new URL(request.url).origin).catch(async (err) => {
      console.error(err);
      await telegram(env, 'sendMessage', {
        chat_id: message.chat.id,
        text: '⚠️ Something went wrong handling that. Please try again.',
      }).catch(() => {});
    });
  }
  return json({ ok: true });
}

// Owner sends the bot a forwarded post, a song, or a t.me post link from any
// channel. Every song goes through the same duplicate pipeline and is
// indexed in place; suspected duplicates are never added until the owner
// approves them with the inline buttons.
async function handleOwnerMessage(env, message, origin = '') {
  const reply = async (text, extra = {}) => {
    const sent = await telegram(env, 'sendMessage', { chat_id: message.chat.id, text, ...extra });
    // Keep the chat clean: ordinary bot replies delete themselves after
    // 2 minutes. Approval requests and menus stay until handled.
    if (sent.ok && !text.startsWith('⚠️') && !extra.reply_markup) {
      await scheduleBotMessageDelete(env, message.chat.id, sent.result.message_id, 120);
    }
    return sent;
  };

  const text = (message.text || '').trim();
  const command = text.split(/\s+/)[0].toLowerCase().replace(/@.*$/, '');

  if (['/start', '/menu', '/help'].includes(command)) {
    return reply(MENU_TEXT, { reply_markup: menuKeyboard() });
  }
  if (command === '/addchannel') {
    const arg = text.replace(/^\/addchannel(@\S+)?/i, '').trim();
    if (arg) return startChannelImport(env, arg, reply);
    await setBotState(env, 'awaiting_channel', '1', 600);
    return reply(
      'Send me the channel to import: its ID (-100...), @name, or a post link from it.\n' +
        'Make sure this bot is admin in that channel first.',
    );
  }
  if (command === '/setup') {
    return reply(
      '🛠 Setup\n\n' +
        '1. Add this bot as admin in your music channel.\n' +
        '2. Tap "Add channel" in /menu and send the channel ID, @name, or a post link. ' +
        'All its songs are indexed in place — nothing is copied.\n' +
        '3. Send /settings to get your private website settings link.\n\n' +
        'New songs posted in the channel appear in the player automatically. ' +
        'Suspected duplicates always wait for your approval.',
      { reply_markup: menuKeyboard() },
    );
  }
  if (command === '/stats') return reply(await botStatsText(env));
  if (command === '/settings') {
    if (!env.ADMIN_SECRET) return reply('⚠️ ADMIN_SECRET is not set on the Worker, so settings links cannot work yet.');
    const token = await makeSettingsToken(env);
    return reply(
      '⚙️ Website settings (link works for 24 hours):\n' +
        `${origin}/#settings=${token}`,
    );
  }
  // After /addchannel, the next plain message is the channel reference.
  if (text && !text.startsWith('/') && (await getBotState(env, 'awaiting_channel'))) {
    await clearBotState(env, 'awaiting_channel');
    return startChannelImport(env, text, reply);
  }
  if (command === '/imports') return reply(await importStatusText(env));
  if (command === '/cancelimport') return cancelImports(env, reply);
  if (/^\/import(\s|$)/i.test(text) || parseChannelRef(text)) {
    return startChannelImport(env, text.replace(/^\/import\s*/i, ''), reply);
  }

  // A song forwarded with a t.me link in its caption is that song, not the
  // linked post: ingest the attachment directly.
  if (extractTrack(message, 'incoming')) {
    await clearBotState(env, 'awaiting_channel');
    return ingestCandidate(env, {
      track: extractTrack(message, 'incoming'),
      sourceKeys: sourceIdentities(message),
      copyFrom: { chat_id: message.chat.id, message_id: message.message_id },
      reply,
    });
  }
  const link = parseTelegramPostLink(message.text || message.caption || '');
  if (link) {
    // Inspect first: forward the post to a private dump chat just
    // long enough to read its song info, then delete the temporary copy.
    const dumpChat = env.DUMP_CHAT_ID || env.OWNER_ID;
    const inspected = await telegram(env, 'forwardMessage', {
      chat_id: dumpChat,
      from_chat_id: link.chat_id,
      message_id: link.message_id,
      disable_notification: true,
    });
    if (!inspected.ok) {
      return reply(
        'Could not read that post. If the source channel is private, add this bot there first.',
      );
    }
    const sourceKeys = [`${link.chat_id}:${link.message_id}`, ...sourceIdentities(inspected.result)];
    const track = extractTrack(inspected.result, 'incoming');
    await telegram(env, 'deleteMessage', {
      chat_id: dumpChat,
      message_id: inspected.result.message_id,
    });
    return ingestCandidate(env, {
      track,
      sourceKeys,
      copyFrom: { chat_id: link.chat_id, message_id: link.message_id },
      reply,
    });
  }

  if (message.text) {
    return reply(MENU_TEXT, { reply_markup: menuKeyboard() });
  }

  await clearBotState(env, 'awaiting_channel');
  return ingestCandidate(env, {
    track: extractTrack(message, 'incoming'),
    sourceKeys: sourceIdentities(message),
    copyFrom: { chat_id: message.chat.id, message_id: message.message_id },
    reply,
  });
}

// The duplicate pipeline. Order matters:
//   1. exact source post already ingested        -> skip
//   2. exact same file (file_unique_id)          -> skip
//   3. same song already in flight / awaiting    -> skip, point at it
//   4. suspected duplicate by song info          -> ask the owner, do not add
//   5. otherwise reserve, index in place, record sources
// This is what catches the same song forwarded from two different channels:
// the source differs, but the file identity (step 2) or the song info
// (step 4) still matches.
async function ingestCandidate(env, { track, sourceKeys, copyFrom, reply, skipCleanup = false }) {

  if (!track) {
    await reply('That is not a song, so nothing was added to the player.');
    return { status: 'skipped_non_audio' };
  }

  if (!skipCleanup) await cleanupPending(env);

  for (const key of sourceKeys) {
    const seen = await env.DB.prepare('SELECT source_key FROM ingest_sources WHERE source_key = ?')
      .bind(key)
      .first();
    if (seen) {
      await reply(`Already handled: ${describeTrack(track)} — that exact post was processed before.`);
      return { status: 'skipped_exact' };
    }
  }

  if (track.file_unique_id) {
    const existing = await env.DB.prepare(
      `SELECT title, performer, hidden, hidden_reason FROM tracks
       WHERE file_unique_id = ? AND duplicate_of IS NULL`,
    )
      .bind(track.file_unique_id)
      .first();
    // A canonical copy whose post was deleted must not block this live copy:
    // fall through and indexTrack swaps which post is canonical.
    if (existing && existing.hidden_reason !== 'unavailable') {
      await reply(existing.hidden_reason === 'removed'
        ? 'That song was removed from the player before, so it stays removed.'
        : existing.hidden
          ? `Already indexed but hidden (over 20 MB): ${describeTrack(existing)}.`
          : `Already in your library: ${describeTrack(existing)}. ` +
            'Same file, even though it came from a different channel.');
      return { status: 'skipped_exact' };
    }
  }

  const dedupeKey = track.file_unique_id || sourceKeys[0] || randomId();
  if (dedupeKey) {
    const pending = await env.DB.prepare(
      'SELECT status FROM pending_ingests WHERE dedupe_key = ?',
    )
      .bind(dedupeKey)
      .first();
    if (pending?.status === 'awaiting_approval') {
      await reply('That song is already waiting for your approval above.');
      return { status: 'awaiting_approval' };
    }
    if (pending) {
      await reply('That song is already being added.');
      return { status: 'skipped_exact' };
    }
  }

  const suspected = await findSuspectedDuplicate(env, track);
  if (suspected && dedupeKey) {
    const id = randomId();
    const inserted = await env.DB.prepare(
      `INSERT OR IGNORE INTO pending_ingests
         (id, dedupe_key, status, from_chat_id, from_message_id, source_keys,
          file_unique_id, title, performer, duration, file_size, suspected_of, expires_at)
       VALUES (?, ?, 'awaiting_approval', ?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch() + 604800)`,
    )
      .bind(
        id, dedupeKey, String(copyFrom.chat_id), copyFrom.message_id,
        JSON.stringify(sourceKeys), track.file_unique_id, track.title,
        track.performer, track.duration, track.file_size, suspected.source_key,
      )
      .run();
    if (!inserted.meta?.changes) {
      await reply('That song is already waiting for your approval above.');
      return { status: 'awaiting_approval' };
    }
    await reply(
      '⚠️ Possible duplicate — not added yet.\n\n' +
        `New: ${describeTrack(track)}\n` +
        `Already in library: ${describeTrack(suspected)}\n\n` +
        'Add it anyway?',
      {
        reply_markup: {
          inline_keyboard: [[
            { text: '✅ Add anyway', callback_data: `add:${id}` },
            { text: '❌ Skip', callback_data: `skip:${id}` },
          ]],
        },
      },
    );
    return { status: 'awaiting_approval' };
  }

  return indexInPlace(env, { track, sourceKeys, copyFrom, dedupeKey, reply });
}

async function indexInPlace(env, { track, sourceKeys, copyFrom, dedupeKey, reply }) {
  // Index in place: the song stays in its own channel, nothing is copied.
  let pendingId = null;
  if (dedupeKey) {
    pendingId = randomId();
    const reserved = await env.DB.prepare(
      `INSERT OR IGNORE INTO pending_ingests
         (id, dedupe_key, status, from_chat_id, from_message_id, source_keys,
          file_unique_id, title, performer, duration, file_size, expires_at)
       VALUES (?, ?, 'indexing', ?, ?, ?, ?, ?, ?, ?, ?, unixepoch() + 86400)`,
    )
      .bind(
        pendingId, dedupeKey, String(copyFrom.chat_id), copyFrom.message_id,
        JSON.stringify(sourceKeys), track.file_unique_id, track.title,
        track.performer, track.duration, track.file_size,
      )
      .run();
    if (!reserved.meta?.changes) {
      await reply('That song is already being added.');
      return { status: 'skipped_exact' };
    }
  }

  const sourceKey =
    sourceKeys.find((k) => /^-?\d+:\d+$/.test(k)) ||
    sourceKeys.find((k) => /^@[A-Za-z0-9_]+:\d+$/.test(k)) ||
    `file:${track.file_unique_id || dedupeKey}`;
  const channelMessageId = Number(sourceKey.split(':').pop()) || null;
  const duplicateOf = await indexTrack(
    env,
    { ...track, source_key: sourceKey, channel_message_id: channelMessageId },
    channelMessageId,
  );
  for (const key of sourceKeys) {
    await env.DB.prepare('INSERT OR IGNORE INTO ingest_sources (source_key) VALUES (?)')
      .bind(key)
      .run();
  }
  if (pendingId) {
    await env.DB.prepare("UPDATE pending_ingests SET status = 'indexed' WHERE id = ?")
      .bind(pendingId)
      .run();
  }

  if (duplicateOf === null && track.hidden === 0) {
    // indexTrack returns null when the song was previously removed by hand.
    const removed = await env.DB.prepare(
      "SELECT 1 AS x FROM tracks WHERE source_key = ? AND hidden_reason = 'removed'",
    ).bind(sourceKey).first().catch(() => null);
    if (removed) {
      await reply('That song was removed from the player before, so it stays removed.');
      return { status: 'skipped_exact' };
    }
  }
  if (duplicateOf) {
    await reply('Already in your library (same file), so it was not added twice.');
    return { status: 'skipped_exact' };
  }
  if (track.hidden) {
    await reply('Indexed, but it is over 20 MB so it stays hidden in the player.');
    return { status: 'copied_hidden' };
  }
  await reply(`Added to the player: ${describeTrack(track)}`);
  return { status: 'added' };
}

const MENU_TEXT =
  '🎵 Music bot\n\n' +
  'Forward a song to add it, or add a channel (bot must be admin there).';

function menuKeyboard() {
  return {
    inline_keyboard: [
      [{ text: '➕ Add channel', callback_data: 'menu:addchannel' }],
      [
        { text: '📥 Status', callback_data: 'menu:imports' },
        { text: '⚙️ Settings', callback_data: 'menu:settings' },
      ],
    ],
  };
}

async function setBotState(env, key, value, ttlSeconds) {
  await env.DB.prepare(
    `INSERT INTO bot_state (key, value, expires_at) VALUES (?, ?, unixepoch() + ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`,
  ).bind(key, value, ttlSeconds).run();
}
async function getBotState(env, key) {
  const row = await env.DB.prepare(
    'SELECT value FROM bot_state WHERE key = ? AND expires_at > unixepoch()',
  ).bind(key).first();
  return row?.value || null;
}
async function clearBotState(env, key) {
  await env.DB.prepare('DELETE FROM bot_state WHERE key = ?').bind(key).run();
}
async function scheduleBotMessageDelete(env, chatId, messageId, delaySeconds) {
  await env.DB.prepare(
    'INSERT OR IGNORE INTO bot_messages (chat_id, message_id, delete_at) VALUES (?, ?, unixepoch() + ?)',
  ).bind(String(chatId), messageId, delaySeconds).run().catch(() => {});
}
async function cleanupBotMessages(env) {
  const { results } = await env.DB.prepare(
    'SELECT chat_id, message_id FROM bot_messages WHERE delete_at <= unixepoch() LIMIT 50',
  ).all().catch(() => ({ results: [] }));
  await Promise.all(results.map((row) =>
    telegram(env, 'deleteMessage', { chat_id: row.chat_id, message_id: row.message_id })
      .catch(() => {})));
  if (results.length) {
    await env.DB.prepare(
      'DELETE FROM bot_messages WHERE delete_at <= unixepoch()',
    ).run().catch(() => {});
  }
}
async function botStatsText(env) {
  const row = await env.DB.prepare(
    `SELECT SUM(hidden = 0) AS visible, SUM(hidden = 1) AS hidden FROM tracks`,
  ).first();
  const imports = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM channel_imports WHERE status = 'active'",
  ).first();
  return `📊 Library: ${row?.visible || 0} songs in the player, ${row?.hidden || 0} hidden.\n` +
    `Active imports: ${imports?.n || 0}.`;
}

async function handleCallback(env, callback, origin = '') {
  if (String(callback.data || '').startsWith('menu:')) {
    return handleMenuCallback(env, callback, origin);
  }
  return handleApprovalCallback(env, callback);
}

async function handleMenuCallback(env, callback, origin = '') {
  const answer = (text) =>
    telegram(env, 'answerCallbackQuery', { callback_query_id: callback.id, text });
  if (!env.OWNER_ID || String(callback.from?.id) !== String(env.OWNER_ID)) {
    return answer('Not allowed.');
  }
  const action = String(callback.data).slice(5);
  const chatId = callback.message?.chat?.id;
  const reply = async (text, extra = {}) => {
    const sent = await telegram(env, 'sendMessage', { chat_id: chatId, text, ...extra });
    if (sent.ok && !extra.reply_markup) {
      await scheduleBotMessageDelete(env, chatId, sent.result.message_id, 120);
    }
    return sent;
  };
  await answer('');
  if (action === 'addchannel') {
    await setBotState(env, 'awaiting_channel', '1', 600);
    return reply(
      'Send me the channel to import: its ID (-100...), @name, or a post link from it.\n' +
        'Make sure this bot is admin in that channel first.',
    );
  }
  if (action === 'imports') return reply(await importStatusText(env));
  if (action === 'cancelimport') return cancelImports(env, reply);
  if (action === 'settings') {
    if (!env.ADMIN_SECRET) return reply('⚠️ ADMIN_SECRET is not set on the Worker, so settings links cannot work yet.');
    if (!origin) return reply('Send /settings and I will give you a private settings link.');
    const token = await makeSettingsToken(env);
    return reply('⚙️ Website settings (link works for 24 hours):\n' + `${origin}/#settings=${token}`);
  }
  return reply(MENU_TEXT, { reply_markup: menuKeyboard() });
}

async function decideApproval(env, id, action) {
  const pending = await env.DB.prepare(
    "SELECT * FROM pending_ingests WHERE id = ? AND status = 'awaiting_approval'",
  ).bind(id).first();
  if (!pending) return { ok: false, message: 'Already handled.' };
  if (pending.expires_at <= Math.floor(Date.now() / 1000)) {
    await env.DB.prepare('DELETE FROM pending_ingests WHERE id = ?').bind(id).run();
    return { ok: false, message: 'That approval request expired. Send the song again.' };
  }
  if (action === 'skip') {
    // Remember the skipped post, or every daily full scan would ask again.
    let skippedKeys = [];
    try { skippedKeys = JSON.parse(pending.source_keys || '[]'); } catch { skippedKeys = []; }
    for (const key of skippedKeys) {
      await env.DB.prepare('INSERT OR IGNORE INTO ingest_sources (source_key) VALUES (?)')
        .bind(key).run().catch(() => {});
    }
    await env.DB.prepare('DELETE FROM pending_ingests WHERE id = ?').bind(id).run();
    return { ok: true, message: `Skipped: ${describeTrack(pending)}` };
  }
  if (action !== 'add') return { ok: false, message: 'Unknown action.' };
  const claimed = await env.DB.prepare(
    "UPDATE pending_ingests SET status = 'indexing', expires_at = unixepoch() + 86400 " +
      "WHERE id = ? AND status = 'awaiting_approval'",
  ).bind(id).run();
  if (!claimed.meta?.changes) return { ok: false, message: 'Already handled.' };

  const dumpChat = env.DUMP_CHAT_ID || env.OWNER_ID;
  const inspected = await telegram(env, 'forwardMessage', {
    chat_id: dumpChat, from_chat_id: pending.from_chat_id,
    message_id: pending.from_message_id, disable_notification: true,
  });
  if (!inspected.ok) {
    await env.DB.prepare("UPDATE pending_ingests SET status = 'awaiting_approval' WHERE id = ?")
      .bind(id).run();
    return { ok: false, message: 'Could not read that post. Try again.' };
  }
  const track = extractTrack(inspected.result, 'incoming');
  await telegram(env, 'deleteMessage', {
    chat_id: dumpChat, message_id: inspected.result.message_id,
  });
  if (!track) {
    await env.DB.prepare("UPDATE pending_ingests SET status = 'awaiting_approval' WHERE id = ?")
      .bind(id).run();
    return { ok: false, message: 'That post no longer contains a song.' };
  }
  let sourceKeys = [];
  try { sourceKeys = JSON.parse(pending.source_keys || '[]'); } catch { sourceKeys = []; }
  if (!Array.isArray(sourceKeys)) sourceKeys = [];
  const sourceKey =
    sourceKeys.find((k) => /^-?\d+:\d+$/.test(k)) ||
    sourceKeys.find((k) => /^@[A-Za-z0-9_]+:\d+$/.test(k)) ||
    `file:${pending.file_unique_id || pending.dedupe_key}`;
  const channelMessageId = Number(sourceKey.split(':').pop()) || null;
  const dupOf = await indexTrack(env,
    { ...track, source_key: sourceKey, channel_message_id: channelMessageId },
    channelMessageId);
  for (const key of sourceKeys) {
    await env.DB.prepare('INSERT OR IGNORE INTO ingest_sources (source_key) VALUES (?)')
      .bind(key).run();
  }
  await env.DB.prepare("UPDATE pending_ingests SET status = 'indexed' WHERE id = ?").bind(id).run();
  if (dupOf) return { ok: true, message: 'Already in your library (same file).' };
  const removedRow = await env.DB.prepare(
    "SELECT 1 AS x FROM tracks WHERE source_key = ? AND hidden_reason = 'removed'",
  ).bind(sourceKey).first().catch(() => null);
  if (removedRow) return { ok: true, message: 'That song was removed before, so it stays removed.' };
  if (track.hidden) return { ok: true, message: 'Indexed, but it is over 20 MB so it stays hidden in the player.' };
  return { ok: true, message: `Added: ${describeTrack(pending)}` };
}

async function handleApprovalCallback(env, callback) {
  const answer = (text) =>
    telegram(env, 'answerCallbackQuery', { callback_query_id: callback.id, text });
  if (!env.OWNER_ID || String(callback.from?.id) !== String(env.OWNER_ID)) {
    return answer('Not allowed.');
  }
  const match = String(callback.data || '').match(/^(add|skip):([a-f0-9]+)$/);
  if (!match) return answer('Unknown action.');
  const result = await decideApproval(env, match[2], match[1]);
  const chatId = callback.message?.chat?.id;
  const messageId = callback.message?.message_id;
  if ((result.ok || /Already handled|expired/.test(result.message)) && chatId && messageId) {
    await telegram(env, 'editMessageText', {
      chat_id: chatId, message_id: messageId, text: result.message,
    });
  }
  return answer(result.message.slice(0, 190));
}

async function findSuspectedDuplicate(env, track) {
  const { results } = await env.DB.prepare(
    `SELECT source_key, title, performer, duration, file_size
     FROM tracks WHERE duplicate_of IS NULL AND hidden = 0 AND (
       title_norm = ? OR title_norm IS NULL OR (
         duration IS NOT NULL AND ? IS NOT NULL AND ABS(duration - ?) <= 2
         AND file_size IS NOT NULL AND ? IS NOT NULL
         AND ABS(file_size - ?) <= MAX(file_size, ?) * 0.01))`,
  ).bind(normalizeText(track.title), track.duration, track.duration,
    track.file_size, track.file_size, track.file_size).all();
  let best = null;
  let bestScore = 0;
  for (const existing of results) {
    const score = similarityScore(track, existing);
    if (score > bestScore) {
      bestScore = score;
      best = existing;
    }
  }
  return bestScore >= SUSPECTED_THRESHOLD ? best : null;
}

async function cleanupPending(env) {
  await env.DB.prepare('DELETE FROM pending_ingests WHERE expires_at < unixepoch()').run();
}

function describeTrack(track) {
  const clip = (v) => String(v).length > 120 ? String(v).slice(0, 117) + '…' : String(v);
  const parts = [clip(track.title || 'Untitled')];
  if (track.performer) parts.push(`by ${clip(track.performer)}`);
  if (track.duration) parts.push(`(${Math.floor(track.duration / 60)}:${String(track.duration % 60).padStart(2, '0')})`);
  if (track.file_size) parts.push(`[${(track.file_size / 1_000_000).toFixed(1)} MB]`);
  return parts.join(' ');
}

function randomId() {
  return [...crypto.getRandomValues(new Uint8Array(8))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// When a canonical song leaves the player (deleted, channel removed, post
// deleted), promote one hidden duplicate copy from another channel so the
// song does not vanish while a live copy exists. Only a copy that can
// actually stream is promoted.
async function promoteDuplicate(env, canonicalKey) {
  const next = await env.DB.prepare(
    `SELECT source_key FROM tracks
     WHERE duplicate_of = ? AND hidden_reason = 'duplicate'
       AND file_size IS NOT NULL AND file_size <= ?
     ORDER BY updated_at LIMIT 1`,
  ).bind(canonicalKey, MAX_STREAM_BYTES).first().catch(() => null);
  if (!next) return;
  // Demote the old canonical first: the partial unique index allows only
  // one row per file with duplicate_of IS NULL, even a hidden/removed one.
  await env.DB.prepare(
    'UPDATE tracks SET duplicate_of = ? WHERE source_key = ?',
  ).bind(next.source_key, canonicalKey).run().catch(() => {});
  await env.DB.prepare(
    `UPDATE tracks SET hidden = 0, hidden_reason = NULL, duplicate_of = NULL,
       updated_at = unixepoch() WHERE source_key = ?`,
  ).bind(next.source_key).run().catch(() => {});
  // Remaining copies now duplicate the promoted row, so a later removal of
  // that row can promote the next copy in turn.
  await env.DB.prepare(
    'UPDATE tracks SET duplicate_of = ? WHERE duplicate_of = ?',
  ).bind(next.source_key, canonicalKey).run().catch(() => {});
}

// Index a post in place in its own channel (new post, edit, or scan). Exact-file duplicates posted directly are recorded as
// hidden duplicates so they never show twice in the player.
async function indexTrack(env, track, channelMessageId) {
  const removed = await env.DB.prepare(
    "SELECT 1 AS x FROM tracks WHERE source_key = ? AND hidden_reason = 'removed'",
  ).bind(track.source_key).first().catch(() => null);
  if (removed) return null;
  let duplicateOf = null;
  if (track.file_unique_id) {
    const existing = await env.DB.prepare(
      `SELECT source_key, hidden_reason FROM tracks
       WHERE file_unique_id = ? AND duplicate_of IS NULL AND source_key != ?`,
    )
      .bind(track.file_unique_id, track.source_key)
      .first();
    if (existing?.hidden_reason === 'unavailable' && !track.hidden) {
      // The canonical post is gone but this copy is live: demote the dead
      // row first so the unique index lets this one become canonical.
      await env.DB.prepare(
        `UPDATE tracks SET hidden = 1, hidden_reason = 'duplicate', duplicate_of = ?
         WHERE source_key = ?`,
      ).bind(track.source_key, existing.source_key).run();
    } else if (existing) duplicateOf = existing.source_key;
  }

  try {
    await upsertTrack(env, {
      ...track,
      hidden: duplicateOf ? 1 : track.hidden,
      hidden_reason: duplicateOf ? 'duplicate' : track.hidden_reason,
      duplicate_of: duplicateOf,
    });
  } catch (err) {
    // Parallel ingest of the same file won the canonical unique index:
    // record this post as its hidden duplicate instead of throwing.
    if (!track.file_unique_id || duplicateOf ||
        !/unique|constraint/i.test(String(err?.message || err))) throw err;
    const winner = await env.DB.prepare(
      'SELECT source_key FROM tracks WHERE file_unique_id = ? AND duplicate_of IS NULL',
    ).bind(track.file_unique_id).first();
    if (!winner) throw err;
    duplicateOf = winner.source_key;
    await upsertTrack(env, {
      ...track, hidden: 1, hidden_reason: 'duplicate', duplicate_of: duplicateOf,
    });
  }


  // Indexing confirms the copy landed; the reservation can go.
  if (track.file_unique_id) {
    await env.DB.prepare(
      "DELETE FROM pending_ingests WHERE dedupe_key = ? AND status IN ('indexed', 'copied')",
    )
      .bind(track.file_unique_id)
      .run();
  }
  return duplicateOf;
}

// Index every song in a channel post range, in place.
async function migrateRange(env, source, from, to) {
  const dumpChat = env.DUMP_CHAT_ID || env.OWNER_ID;
  const reply = (text, extra = {}) =>
    text.startsWith('⚠️')
      ? telegram(env, 'sendMessage', { chat_id: env.OWNER_ID, text, ...extra })
      : Promise.resolve();
  const result = { added: 0, copied_hidden: 0, awaiting_approval: 0, skipped_exact: 0, skipped_non_audio: 0, failed: 0, error: false };
  const ids = [];
  for (let id = from; id <= to; id++) ids.push(id);

  // Bulk-forward the whole range in one call to read metadata, then
  // bulk-delete the temporary copies. Deleted posts simply do not return.
  const forwarded = await telegram(env, 'forwardMessages', {
    chat_id: dumpChat, from_chat_id: source, message_ids: ids,
    disable_notification: true,
  });
  if (!forwarded.ok || !Array.isArray(forwarded.result)) {
    // A failed batch is not an empty batch: signal the caller to retry the
    // same range instead of advancing past songs it never saw.
    result.error = true;
    return result;
  }
  const messages = forwarded.result;
  result.failed = ids.length - messages.length;
  if (messages.length) {
    await telegram(env, 'deleteMessages', {
      chat_id: dumpChat, message_ids: messages.map((m) => m.message_id),
    });
  }
  await cleanupPending(env).catch(() => {});
  // Group by normalized title: songs with the same title are ingested one
  // at a time so a repost inside the same batch is caught as a suspected
  // duplicate instead of both copies racing past the check in parallel.
  const groups = new Map();
  for (const message of messages) {
    const track = extractTrack(message, 'incoming');
    const titleNorm = track ? normalizeText(track.title) : '';
    const key = titleNorm && titleNorm !== 'untitled' ? titleNorm : message;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(message);
  }
  const groupList = [...groups.values()];
  let cursor = 0;
  async function worker() {
    while (cursor < groupList.length) {
      for (const message of groupList[cursor++]) {
        try {
          const originId = message.forward_origin?.message_id;
          const originChat = message.forward_origin?.chat?.id;
          if (!originId) { result.failed++; continue; }
          const track = extractTrack(message, 'incoming');
          if (!track) { result.skipped_non_audio++; continue; }
          // A post that is itself a forward reports the ORIGINAL channel
          // and post id, not this channel's post id. Never fabricate
          // "<this channel>:<original id>" — that key can collide with a
          // different real post here. Index under the original identity.
          const forwardedIn = originChat && String(originChat) !== String(source);
          const sourceKeys = forwardedIn
            ? sourceIdentities(message)
            : [`${source}:${originId}`, ...sourceIdentities(message)];
          const outcome = await ingestCandidate(env, {
            track, sourceKeys,
            copyFrom: forwardedIn
              ? { chat_id: originChat, message_id: originId }
              : { chat_id: source, message_id: originId },
            reply,
            skipCleanup: true,
          });
          if (outcome.status in result) result[outcome.status]++;
          else result.failed++;
        } catch (err) {
          // One bad song must not stall the whole batch.
          console.error(err);
          result.failed++;
        }
      }
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  return result;
}


function progressBar(pct) {
  const filled = Math.round(Math.min(100, Math.max(0, pct)) / 10);
  return '█'.repeat(filled) + '░'.repeat(10 - filled);
}
function jobScanned(job) {
  // Every post this job processed is counted exactly once, so the counts
  // give progress relative to the job's own start (incremental scans do
  // not start at post 1).
  return (job.added || 0) + (job.copied_hidden || 0) + (job.awaiting_approval || 0) +
    (job.skipped_exact || 0) + (job.skipped_non_audio || 0) + (job.failed || 0);
}
function jobPercent(job) {
  if (!job.last_id) return null;
  const scanned = jobScanned(job);
  const remaining = Math.max(0, job.last_id - job.next_id + 1);
  const total = scanned + remaining;
  return total ? Math.min(100, Math.floor((scanned / total) * 100)) : 100;
}
function importProgressText(job) {
  const scanned = jobScanned(job);
  const pct = jobPercent(job);
  const head = pct === null
    ? `📥 Importing ${job.source_chat_id}\n${progressBar(0)} scanning… ${scanned} posts checked`
    : `📥 Importing ${job.source_chat_id}\n${progressBar(pct)} ${pct}%  (${scanned} posts checked)`;
  return head +
    `\n🎵 Added: ${job.added}   🙈 Hidden >20MB: ${job.copied_hidden}` +
    `\n⚠️ Waiting approval: ${job.awaiting_approval}   ♻️ Duplicates: ${job.skipped_exact}` +
    `\n⏭ Non-song: ${job.skipped_non_audio}   🕳 Empty/deleted: ${job.failed}`;
}
function importKeyboard() {
  return { inline_keyboard: [[
    { text: '🔄 Refresh', callback_data: 'menu:imports' },
    { text: '⛔ Cancel import', callback_data: 'menu:cancelimport' },
  ]] };
}

// Find a channel's last post id by probing (forward + delete). Bot API has
// no history listing, so this is how progress gets a real percentage.
async function probeLastPostId(env, source) {
  const dumpChat = env.DUMP_CHAT_ID || env.OWNER_ID;
  let highest = 0;
  const exists = async (id) => {
    if (id < 1) return false;
    const r = await telegram(env, 'forwardMessage', {
      chat_id: dumpChat, from_chat_id: source, message_id: id,
      disable_notification: true,
    });
    if (r.ok) {
      await telegram(env, 'deleteMessage', { chat_id: dumpChat, message_id: r.result.message_id });
      if (id > highest) highest = id;
      return true;
    }
    // Only "no such message" means the post is absent; anything else (bot
    // not admin, flood limit exhausted, ...) must not be read as end-of-
    // channel, so let the caller treat the probe as failed.
    if (/not found|MESSAGE_ID_INVALID/i.test(r.description || '')) return false;
    throw new Error(r.description || 'probe failed');
  };
  // A deleted probe point does not mean the channel ends there: check a
  // few neighbours before concluding a range is empty.
  const existsNear = async (id) => {
    for (const candidate of [id, id + 1, id + 2, id + 3]) {
      if (await exists(candidate)) return true;
    }
    return false;
  };
  let lo = 0;
  for (const probe of [1, 10, 50, 100, 250]) {
    if (await exists(probe)) lo = probe;
  }
  if (!lo) {
    // Early posts may all be deleted while later ones exist.
    for (const probe of [5, 15, 25, 35, 45, 75, 150, 200]) {
      if (await existsNear(probe)) { lo = highest; break; }
    }
  }
  if (!lo) return 0;
  let hi = Math.max(lo + 1, lo * 2);
  while (hi <= 200000 && (await existsNear(hi))) { lo = highest; hi = Math.max(hi + 1, hi * 2); }
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (await existsNear(mid)) lo = highest;
    else hi = mid;
  }
  // Highest id proven to exist — never an overestimate, so last_scanned_id
  // can never skip past songs that arrive later.
  return highest;
}

const progressEdits = new Map();
async function updateProgressMessage(env, job) {
  // Batches finish in seconds; editing the progress message every batch
  // wastes Telegram API calls. Edit at most every 10s (final edit is separate).
  const last = progressEdits.get(job.id) || 0;
  if (job.progress_message_id && Date.now() - last < 10000) return job.progress_message_id;
  progressEdits.set(job.id, Date.now());
  const text = importProgressText(job);
  if (job.progress_message_id) {
    const edited = await telegram(env, 'editMessageText', {
      chat_id: env.OWNER_ID, message_id: job.progress_message_id,
      text, reply_markup: importKeyboard(),
    });
    if (edited.ok) return job.progress_message_id;
  }
  const sent = await telegram(env, 'sendMessage', {
    chat_id: env.OWNER_ID, text, reply_markup: importKeyboard(),
  });
  if (sent.ok) {
    await env.DB.prepare('UPDATE channel_imports SET progress_message_id = ? WHERE id = ?')
      .bind(sent.result.message_id, job.id).run().catch(() => {});
    return sent.result.message_id;
  }
  return null;
}

// ---------- Whole-channel import ----------

// Owner gives the bot any channel (@name, t.me/name, or a post link from
// it); every song in that channel is indexed in place, in batches, through
// the same duplicate pipeline. Suspected duplicates wait for approval.
async function rememberChannel(env, chat, addedByOwner = false) {
  if (!chat?.id) return;
  // Seeding last_full_scan_at marks a channel the owner actually added;
  // channels only seen via channel_post keep it NULL and are never
  // auto-scanned. Seeding on add also starts the daily-full-scan clock.
  await env.DB.prepare(
    `INSERT INTO channels (chat_id, title, username, last_full_scan_at, updated_at)
     VALUES (?, ?, ?, CASE WHEN ? THEN unixepoch() END, unixepoch())
     ON CONFLICT(chat_id) DO UPDATE SET title = COALESCE(excluded.title, channels.title),
       username = COALESCE(excluded.username, channels.username), updated_at = unixepoch(),
       last_full_scan_at = COALESCE(channels.last_full_scan_at, excluded.last_full_scan_at)
     WHERE COALESCE(excluded.title, channels.title) IS NOT channels.title
        OR COALESCE(excluded.username, channels.username) IS NOT channels.username
        OR (channels.last_full_scan_at IS NULL AND excluded.last_full_scan_at IS NOT NULL)`,
  ).bind(String(chat.id), chat.title || null, chat.username || null,
    addedByOwner ? 1 : 0).run().catch(() => {});
}

async function startChannelImport(env, arg, reply, full = false) {
  const parts = String(arg).trim().split(/\s+/);
  const explicitLastId =
    parts.length > 1 && /^\d+$/.test(parts[1]) ? Number(parts[1]) : null;
  const postLink = parseTelegramPostLink(parts[0]);
  const channel = postLink
    ? { chat_id: postLink.chat_id, username: postLink.chat_id.startsWith('@') ? postLink.chat_id.slice(1) : null }
    : parseChannelRef(parts[0]);
  if (!channel) {
    return reply('Send me a channel ID (-100...), @name, t.me/name, or a post link from it.');
  }


  // Canonicalize @name to the numeric chat_id so jobs, tracks and settings
  // all use one identity for the channel.
  const chatInfo = await telegram(env, 'getChat', { chat_id: channel.chat_id });
  if (chatInfo.ok && chatInfo.result?.id) {
    channel.chat_id = String(chatInfo.result.id);
    channel.username = chatInfo.result.username || channel.username;
    await rememberChannel(env, chatInfo.result, true);
  } else if (!String(channel.chat_id).startsWith('@')) {
    await rememberChannel(env, { id: channel.chat_id }, true);
  } else if (String(channel.chat_id).startsWith('@')) {
    return reply(
      'Could not resolve that channel. Make sure the @name is right and this bot is admin there.',
    );
  }

  let lastId = explicitLastId || null;
  if (!lastId && channel.username) {
    const preview = await fetch(`https://t.me/s/${channel.username}`).catch(() => null);
    if (preview?.ok) lastId = parseLatestPostId(await preview.text(), channel.username);
  }
  // Unknown last post (including post links, which only prove the channel
  // reaches at least that post): the bot finds the real end by probing.
  if (!lastId) lastId = await probeLastPostId(env, channel.chat_id).catch(() => 0);
  if (postLink) lastId = Math.max(lastId || 0, postLink.message_id);

  const existing = await env.DB.prepare(
    "SELECT id, next_id, last_id FROM channel_imports WHERE source_chat_id = ? AND status = 'active'",
  )
    .bind(String(channel.chat_id))
    .first();
  if (existing) {
    return reply(
      `Already importing ${channel.chat_id}: at post ${existing.next_id}` +
        (existing.last_id ? ` of ${existing.last_id}.` : '.'),
    );
  }

  const previous = full ? null : await env.DB.prepare(
    `SELECT MAX(last_id) AS last_id FROM channel_imports
     WHERE source_chat_id = ? AND status = 'done'`,
  ).bind(String(channel.chat_id)).first().catch(() => null);
  const startId = previous?.last_id ? previous.last_id + 1 : 1;
  if (lastId && startId > lastId) {
    await env.DB.prepare(
      'UPDATE channels SET last_checked_at = unixepoch() WHERE chat_id = ?',
    ).bind(String(channel.chat_id)).run().catch(() => {});
    return reply('Already up to date — no new posts since the last scan.');
  }
  const jobId = randomId();
  await env.DB.prepare(
    `INSERT INTO channel_imports (id, source_chat_id, status, next_id, last_id)
     VALUES (?, ?, 'active', ?, ?)`,
  )
    .bind(jobId, String(channel.chat_id), startId, lastId)
    .run();
  const job = await env.DB.prepare('SELECT * FROM channel_imports WHERE id = ?')
    .bind(jobId).first();
  await updateProgressMessage(env, job);
  return reply(
    `🚀 Import started for ${channel.chat_id}` +
      (lastId ? ` — about ${lastId} posts to scan.` : '.') +
      ' Progress updates in the message above; suspected duplicates will ask for your approval.',
  );
}

// Imports run in batches back-to-back for most of each cron minute
// (4 posts in parallel), resuming from next_id, editing one live
// progress message with percentage and counts.
async function processImportBatch(env) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 40000) {
    const job = await env.DB.prepare(
      "SELECT * FROM channel_imports WHERE status = 'active' ORDER BY created_at LIMIT 1",
    ).first();
    if (!job) {
      await autoRescanDueChannels(env);
      return;
    }

    if (!job.last_id) {
      const probed = await probeLastPostId(env, job.source_chat_id).catch(() => 0);
      if (probed) {
        await env.DB.prepare('UPDATE channel_imports SET last_id = ? WHERE id = ?')
          .bind(probed, job.id).run();
        job.last_id = probed;
      }
    }
    const from = job.next_id;
    const to = job.last_id ? Math.min(job.last_id, from + 49) : from + 49;
    const result = await migrateRange(env, job.source_chat_id, from, to);
    if (result.error) {
      // Do not advance next_id or count anything as empty; retry this range
      // on a later cron run. Give up after repeated failures so a channel
      // the bot can no longer read does not retry forever.
      const failures = (job.empty_batches || 0) + 1;
      const giveUp = failures >= 10;
      await env.DB.prepare(
        `UPDATE channel_imports SET status = ?, empty_batches = ?,
           updated_at = unixepoch() WHERE id = ?`,
      ).bind(giveUp ? 'failed' : 'active', failures, job.id).run();
      if (giveUp) {
        await telegram(env, 'sendMessage', {
          chat_id: env.OWNER_ID,
          text:
            `⛔ Scan of ${job.source_chat_id} stopped: I cannot read that channel. ` +
            'Add this bot as admin there, then send the channel again.',
        });
      }
      return;
    }
    const found =
      result.added + result.copied_hidden + result.awaiting_approval +
      result.skipped_exact + result.skipped_non_audio;
    const emptyBatches = found ? 0 : (job.empty_batches || 0) + 1;
    const done =
      (job.last_id && to >= job.last_id) ||
      (!job.last_id && from > 1 && emptyBatches >= 2);
    // An empty first batch is not a dead channel (early posts may all be
    // deleted, and probing may have failed transiently): an unreadable
    // channel already takes the result.error path above. Keep scanning.
    const nothingWorked = false;

    await env.DB.prepare(
      `UPDATE channel_imports SET
         status = ?, next_id = ?,
         added = added + ?, copied_hidden = copied_hidden + ?,
         awaiting_approval = awaiting_approval + ?, skipped_exact = skipped_exact + ?,
         skipped_non_audio = skipped_non_audio + ?, failed = failed + ?,
         empty_batches = ?, updated_at = unixepoch()
       WHERE id = ?`,
    )
      .bind(
        nothingWorked ? 'failed' : done ? 'done' : 'active',
        to + 1,
        result.added, result.copied_hidden, result.awaiting_approval,
        result.skipped_exact, result.skipped_non_audio, result.failed,
        emptyBatches, job.id,
      )
      .run();

    const totals = {
      ...job,
      added: job.added + result.added,
      copied_hidden: job.copied_hidden + result.copied_hidden,
      awaiting_approval: job.awaiting_approval + result.awaiting_approval,
      skipped_exact: job.skipped_exact + result.skipped_exact,
      skipped_non_audio: job.skipped_non_audio + result.skipped_non_audio,
      failed: job.failed + result.failed,
      next_id: to + 1,
    };
    if (nothingWorked) {
      await telegram(env, 'sendMessage', {
        chat_id: env.OWNER_ID,
        text:
          `⛔ Import of ${job.source_chat_id} stopped: I cannot read that channel. ` +
          'Add this bot as admin there, then send the channel again.',
      });
      return;
    }
    if (done) {
      await env.DB.prepare(
        `UPDATE channels SET last_scanned_id = MAX(last_scanned_id, ?),
           last_checked_at = unixepoch(),
           last_full_scan_at = CASE WHEN ? THEN unixepoch() ELSE last_full_scan_at END
         WHERE chat_id = ?`,
      ).bind(totals.last_id || 0,
        (totals.added + totals.copied_hidden + totals.awaiting_approval +
         totals.skipped_exact + totals.skipped_non_audio + totals.failed) >=
          (totals.last_id || 0) * 0.9 ? 1 : 0,
        job.source_chat_id)
        .run().catch(() => {});
      const finalText =
        `✅ Import finished for ${job.source_chat_id}\n${progressBar(100)} 100%\n` +
        `🎵 Added: ${totals.added}   🙈 Hidden >20MB: ${totals.copied_hidden}\n` +
        `⚠️ Waiting approval: ${totals.awaiting_approval}   ♻️ Duplicates skipped: ${totals.skipped_exact}\n` +
        `⏭ Non-song skipped: ${totals.skipped_non_audio}   🕳 Empty/deleted: ${totals.failed}`;
      if (totals.progress_message_id) {
        await telegram(env, 'editMessageText', {
          chat_id: env.OWNER_ID, message_id: totals.progress_message_id, text: finalText,
        });
      } else {
        await telegram(env, 'sendMessage', { chat_id: env.OWNER_ID, text: finalText });
      }
      continue;
    }
    await updateProgressMessage(env, totals);
  }
}

async function autoRescanDueChannels(env) {
  // Default: one full scan per channel per day, fully automatic.
  const fullDue = await env.DB.prepare(
    `SELECT chat_id FROM channels
     WHERE scan_interval_hours > 0 AND last_full_scan_at IS NOT NULL
       AND last_full_scan_at < unixepoch() - 86400
       AND NOT EXISTS (SELECT 1 FROM channel_imports i
                       WHERE i.source_chat_id = channels.chat_id AND i.status = 'active')
     ORDER BY last_full_scan_at LIMIT 1`,
  ).first().catch(() => null);
  if (fullDue) {
    const lastId = await probeLastPostId(env, fullDue.chat_id).catch(() => 0);
    if (!lastId) {
      await env.DB.prepare(
        'UPDATE channels SET last_full_scan_at = unixepoch() - 82800 WHERE chat_id = ?',
      ).bind(fullDue.chat_id).run().catch(() => {});
    }
    if (lastId) {
      await env.DB.prepare(
        `INSERT INTO channel_imports (id, source_chat_id, status, next_id, last_id)
         VALUES (?, ?, 'active', 1, ?)`,
      ).bind(randomId(), fullDue.chat_id, lastId).run();
      return;
    }
  }
  const due = await env.DB.prepare(
    `SELECT c.chat_id, c.last_scanned_id FROM channels c
     WHERE c.scan_interval_hours > 0 AND c.last_checked_at IS NOT NULL
       AND c.last_checked_at < unixepoch() - c.scan_interval_hours * 3600
       AND NOT EXISTS (SELECT 1 FROM channel_imports i
                       WHERE i.source_chat_id = c.chat_id AND i.status = 'active')
     ORDER BY c.last_checked_at LIMIT 1`,
  ).first().catch(() => null);
  if (due) {
    const lastId = await probeLastPostId(env, due.chat_id).catch(() => 0);
    await env.DB.prepare(
      'UPDATE channels SET last_checked_at = unixepoch() WHERE chat_id = ?',
    ).bind(due.chat_id).run().catch(() => {});
    if (lastId > (due.last_scanned_id || 0)) {
      await env.DB.prepare(
        `INSERT INTO channel_imports (id, source_chat_id, status, next_id, last_id)
         VALUES (?, ?, 'active', ?, ?)`,
      ).bind(randomId(), due.chat_id, (due.last_scanned_id || 0) + 1, lastId).run();
      return;
    }
  }
  await verifyExistingTracks(env);
}

// Rotating verification: songs whose channel post was deleted are hidden.
async function verifyExistingTracks(env) {
  // At most once per 6 hours: this used to run every cron minute and write
  // 50 track rows each time, burning the D1 write quota for nothing.
  await setBotState(env, 'last_verify', '1', 21600).catch(() => {});
  const channel = await env.DB.prepare(
    'SELECT chat_id FROM channels ORDER BY updated_at LIMIT 1',
  ).first().catch(() => null);
  if (!channel) return;
  // Rotate even when there is nothing to verify, so one empty channel
  // cannot block verification of the rest forever.
  const rotate = () => env.DB.prepare(
    'UPDATE channels SET updated_at = unixepoch() WHERE chat_id = ?',
  ).bind(channel.chat_id).run().catch(() => {});
  const { results } = await env.DB.prepare(
    `SELECT source_key, channel_message_id FROM tracks
     WHERE hidden = 0 AND source_key LIKE ? ESCAPE '\\' AND channel_message_id IS NOT NULL
     ORDER BY updated_at LIMIT 50`,
  ).bind(escapeLike(channel.chat_id) + ':%').all().catch(() => ({ results: [] }));
  if (!results.length) return rotate();
  const dumpChat = env.DUMP_CHAT_ID || env.OWNER_ID;
  const forwarded = await telegram(env, 'forwardMessages', {
    chat_id: dumpChat, from_chat_id: channel.chat_id,
    message_ids: results.map((r) => r.channel_message_id),
    disable_notification: true,
  });
  if (!forwarded.ok || !Array.isArray(forwarded.result)) return rotate();
  const returned = forwarded.result;
  if (returned.length) {
    await telegram(env, 'deleteMessages', {
      chat_id: dumpChat, message_ids: returned.map((m) => m.message_id),
    });
  }
  const alive = new Set(
    returned.filter((m) => extractTrack(m, 'incoming'))
      .map((m) => m.forward_origin?.message_id).filter(Boolean),
  );
  // If Telegram omitted forward_origin on returned posts we cannot tell
  // which songs are alive; never mass-hide on missing metadata.
  const originCount = returned.filter((m) => m.forward_origin?.message_id).length;
  if (returned.length && originCount < returned.length) return rotate();
  const aliveKeys = results
    .filter((row) => alive.has(row.channel_message_id)).map((row) => row.source_key);
  if (aliveKeys.length) {
    await env.DB.prepare(
      `UPDATE tracks SET updated_at = unixepoch()
       WHERE source_key IN (${aliveKeys.map(() => '?').join(',')})`,
    ).bind(...aliveKeys).run().catch(() => {});
  }
  for (const row of results) {
    if (!alive.has(row.channel_message_id)) {
      await env.DB.prepare(
        "UPDATE tracks SET hidden = 1, hidden_reason = 'unavailable', updated_at = unixepoch() WHERE source_key = ?",
      ).bind(row.source_key).run();
      await promoteDuplicate(env, row.source_key);
    }
  }
  return rotate();
}

async function importStatusText(env) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM channel_imports WHERE status = 'active' ORDER BY created_at",
  ).all();
  if (!results.length) return 'No channel import is running.';
  return results.map((job) => importProgressText(job)).join('\n\n');
}

async function cancelImports(env, reply) {
  const cancelled = await env.DB.prepare(
    "UPDATE channel_imports SET status = 'cancelled', updated_at = unixepoch() WHERE status = 'active'",
  ).run();
  return reply(
    cancelled.meta?.changes ? 'Channel import cancelled.' : 'No channel import is running.',
  );
}

async function upsertTrack(env, t) {
  await env.DB.prepare(
    `INSERT INTO tracks (source_key, channel_message_id, file_id, file_unique_id, title,
       performer, title_norm, performer_norm, duration, file_size, mime_type, file_name,
       caption, thumb_file_id, hidden, hidden_reason, duplicate_of, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch())
     ON CONFLICT(source_key) DO UPDATE SET
       file_id = excluded.file_id, file_unique_id = excluded.file_unique_id,
       title = excluded.title, performer = excluded.performer,
       title_norm = excluded.title_norm, performer_norm = excluded.performer_norm,
       duration = excluded.duration, file_size = excluded.file_size,
       mime_type = excluded.mime_type, file_name = excluded.file_name,
       caption = excluded.caption, thumb_file_id = excluded.thumb_file_id,
       hidden = excluded.hidden, hidden_reason = excluded.hidden_reason,
       duplicate_of = excluded.duplicate_of, updated_at = unixepoch()`,
  )
    .bind(
      t.source_key, t.channel_message_id, t.file_id, t.file_unique_id, t.title,
      t.performer, normalizeText(t.title), normalizeText(t.performer), t.duration,
      t.file_size, t.mime_type, t.file_name, t.caption, t.thumb_file_id,
      t.hidden, t.hidden_reason, t.duplicate_of || null,
    )
    .run();
}

// Cheap aggregate ETag: one D1 row read instead of the whole library when
// the client's copy is still current; Cache-Control lets browsers and the
// service worker skip the Worker entirely inside the freshness window.
async function libraryEtag(env, kind) {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n, COALESCE(MAX(updated_at), 0) AS mx,
            COALESCE(SUM(file_size), 0) AS sz,
            COALESCE(SUM(channel_message_id), 0) AS ids
     FROM tracks WHERE hidden = 0`,
  ).first().catch(() => null);
  return row ? `"${kind}-${row.n}-${row.mx}-${row.sz}-${row.ids}"` : null;
}
function notModified(request, etag, maxAge) {
  if (!etag || request?.headers.get('if-none-match') !== etag) return null;
  return new Response(null, {
    status: 304,
    headers: { etag, 'cache-control': `public, max-age=${maxAge}, stale-while-revalidate=300` },
  });
}

async function listTracks(url, env, request) {
  const q = (url.searchParams.get('q') || '').trim();
  // Token search over normalized title/performer (Persian/Arabic variants
  // flattened) plus caption and file name. Every token must match.
  const tokens = q.split(/\s+/).map(normalizeText).filter(Boolean).slice(0, 8);
  const conditions = tokens.map(
    () => "(title_norm LIKE ? OR performer_norm LIKE ? OR caption LIKE ? OR file_name LIKE ?)",
  );
  const binds = tokens.flatMap((t) => {
    const like = `%${t}%`;
    return [like, like, like, like];
  });
  let etag = null;
  if (!tokens.length) {
    etag = await libraryEtag(env, 'tracks');
    const hit = notModified(request, etag, 60);
    if (hit) return hit;
  }
  const { results } = await env.DB.prepare(
    `SELECT source_key AS id, title, performer, duration, file_size, mime_type,
            file_name, caption, updated_at, channel_message_id,
            (thumb_file_id IS NOT NULL) AS has_cover
     FROM tracks
     WHERE hidden = 0 ${conditions.length ? 'AND ' + conditions.join(' AND ') : ''}
     ORDER BY channel_message_id DESC, updated_at DESC`,
  )
    .bind(...binds)
    .all();
  return json({ tracks: results }, 200, etag
    ? { etag, 'cache-control': 'public, max-age=60, stale-while-revalidate=300' }
    : { 'cache-control': 'private, max-age=30' });
}

async function stats(env, request) {
  const row = await env.DB.prepare(
    `SELECT
       SUM(hidden = 0) AS visible,
       SUM(hidden = 1 AND hidden_reason = 'too_large') AS hidden_too_large,
       SUM(hidden = 1 AND COALESCE(hidden_reason, '') != 'too_large') AS hidden_other
     FROM tracks`,
  ).first();
  const etag = `"stats-${row?.visible || 0}-${row?.hidden_too_large || 0}-${row?.hidden_other || 0}"`;
  const hit = notModified(request, etag, 60);
  if (hit) return hit;
  return json(
    { visible: row?.visible || 0, hidden_too_large: row?.hidden_too_large || 0, hidden_other: row?.hidden_other || 0 },
    200, { etag, 'cache-control': 'public, max-age=60, stale-while-revalidate=300' });
}

async function streamTrack(request, env, id, download = false) {
  const track = await env.DB.prepare(
    'SELECT file_id, file_unique_id, file_size, mime_type, file_name, title, performer FROM tracks WHERE source_key = ? AND hidden = 0',
  )
    .bind(id)
    .first();
  if (!track || !track.file_size || track.file_size > MAX_STREAM_BYTES) return json({ error: 'not found' }, 404);
  const filename = download
    ? track.file_name || `${track.performer ? track.performer + ' - ' : ''}${track.title}.mp3`
    : null;
  return proxyTelegramFile(request, env, track.file_id, track.mime_type, 'song:' + (track.file_unique_id || id), async () => {
    // File vanished from Telegram (post deleted): hide it so it stops showing.
    await env.DB.prepare(
      "UPDATE tracks SET hidden = 1, hidden_reason = 'unavailable' WHERE source_key = ?",
    )
      .bind(id)
      .run();
    await promoteDuplicate(env, id);
  }, filename);
}

async function streamCover(request, env, id) {
  const etag = '"cover:' + id.replace(/"/g, '') + '"';
  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, {
      status: 304,
      headers: { etag, 'cache-control': 'private, max-age=604800' },
    });
  }
  const track = await env.DB.prepare(
    'SELECT thumb_file_id FROM tracks WHERE source_key = ? AND hidden = 0',
  )
    .bind(id)
    .first();
  if (!track?.thumb_file_id) return json({ error: 'not found' }, 404);
  return proxyTelegramFile(new Request('https://internal/'), env, track.thumb_file_id, 'image/jpeg', 'cover:' + id);
}

async function proxyTelegramFile(request, env, fileId, mimeType, id, onGone, filename) {
  const etag = '"' + String(id).replace(/"/g, '') + '"';
  if (!request.headers.get('range') && request.headers.get('if-none-match') === etag) {
    return new Response(null, {
      status: 304,
      headers: { etag, 'cache-control': 'private, max-age=604800' },
    });
  }
  const file = await telegram(env, 'getFile', { file_id: fileId });
  if (!file.ok || !file.result?.file_path) {
    // Only a definitive "file is gone" hides the song. A flood limit or
    // transient Telegram error must not permanently hide a live track.
    const gone = file.error_code === 400 || file.error_code === 404;
    if (gone && onGone) await onGone();
    return json({ error: 'file unavailable' }, gone ? 404 : 502);
  }
  const headers = {};
  const range = request.headers.get('range');
  if (range) headers.range = range;
  let upstream;
  try {
    upstream = await fetch(
      `https://api.telegram.org/file/bot${env.BOT_TOKEN}/${file.result.file_path}`,
      { headers },
    );
  } catch (err) {
    return json({ error: 'file unavailable' }, 502);
  }
  if (upstream.status === 404 && onGone) await onGone();
  if (upstream.status === 416) {
    const range416 = upstream.headers.get('content-range');
    return new Response(null, {
      status: 416,
      headers: range416 ? { 'content-range': range416 } : {},
    });
  }
  if (!upstream.ok && upstream.status !== 206) return json({ error: 'file unavailable' }, 502);

  const out = new Headers({
    'content-type': mimeType && /^(audio|image)\//.test(mimeType)
      ? mimeType : 'application/octet-stream',
    'accept-ranges': 'bytes',
    'cache-control': 'private, max-age=604800',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    etag,
  });
  if (filename) {
    out.set('content-disposition',
      "attachment; filename*=UTF-8''" + encodeURIComponent(filename));
  }
  for (const name of ['content-length', 'content-range']) {
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  }
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

async function telegram(env, method, payload) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let data;
    try {
      const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      data = await res.json().catch(() => ({ ok: false }));
    } catch (err) {
      return { ok: false, description: String(err?.message || err) };
    }
    const retryAfter = data?.parameters?.retry_after;
    // Cap the flood wait: a long retry_after must not stall the cron lock;
    // the caller retries the batch on a later run instead.
    if (data?.error_code === 429 && retryAfter && retryAfter <= 20 && attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, (retryAfter + 1) * 1000));
      continue;
    }
    return data;
  }
  return { ok: false };
}

// ---------- Admin check (channel management; the player is public) ----------

async function isAdmin(request, env) {
  if (!env.ADMIN_SECRET) return false;
  const given = request.headers.get('x-admin-secret') || '';
  if (given && (await safeEqual(given, env.ADMIN_SECRET))) return true;
  const auth = request.headers.get('authorization') || '';
  if (auth.startsWith('Bearer ')) return verifySettingsToken(env, auth.slice(7));
  return false;
}

async function hmacHex(secret, text) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function makeSettingsToken(env) {
  const exp = Math.floor(Date.now() / 1000) + 86400;
  return `${exp}.${await hmacHex(env.ADMIN_SECRET, String(exp))}`;
}
async function verifySettingsToken(env, token) {
  const [exp, sig] = String(token).split('.');
  if (!exp || !sig || Number(exp) < Date.now() / 1000) return false;
  return safeEqual(sig, await hmacHex(env.ADMIN_SECRET, exp));
}
async function listChannels(env, includeInternal = false, request = null) {
  let etag = null;
  if (!includeInternal) {
    const agg = await env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM channels) AS cn,
              (SELECT COALESCE(MAX(updated_at), 0) FROM channels) AS cmx,
              (SELECT COUNT(*) FROM tracks WHERE hidden = 0) AS tn`,
    ).first().catch(() => null);
    if (agg) etag = `"channels-${agg.cn}-${agg.cmx}-${agg.tn}"`;
    const hit = notModified(request, etag, 60);
    if (hit) return hit;
  }
  const { results } = await env.DB.prepare(
    `SELECT c.chat_id, c.title, c.username, c.scan_interval_hours,
            c.last_scanned_id, c.last_checked_at, c.last_full_scan_at, c.updated_at,
            COALESCE(g.n, 0) AS songs
     FROM channels c
     LEFT JOIN (
       SELECT substr(source_key, 1, instr(source_key, ':') - 1) AS cid, COUNT(*) AS n
       FROM tracks WHERE hidden = 0 GROUP BY cid
     ) g ON g.cid = c.chat_id
     ORDER BY c.title`,
  ).all().catch(() => ({ results: [] }));
  for (const channel of results) {
    // Backfill a missing title at most once an hour per channel, not on
    // every Settings poll.
    if (includeInternal && !channel.title
        && (channel.updated_at || 0) < Date.now() / 1000 - 3600) {
      const info = await telegram(env, 'getChat', { chat_id: channel.chat_id });
      if (info.ok) {
        channel.title = info.result.title || null;
        channel.username = info.result.username || null;
        await rememberChannel(env, info.result);
      } else {
        await env.DB.prepare('UPDATE channels SET updated_at = unixepoch() WHERE chat_id = ?')
          .bind(channel.chat_id).run().catch(() => {});
      }
    }
  }
  const channels = includeInternal
    ? results
    : results.map(({ chat_id, title, username, songs }) => ({ chat_id, title, username, songs }));
  return json({ channels }, 200, etag
    ? { etag, 'cache-control': 'public, max-age=60, stale-while-revalidate=300' }
    : { 'cache-control': 'private, no-store' });
}
async function adminImports(env) {
  const { results } = await env.DB.prepare(
    'SELECT * FROM channel_imports ORDER BY created_at DESC LIMIT 10',
  ).all();
  const statsRow = await env.DB.prepare(
    'SELECT SUM(hidden = 0) AS visible, SUM(hidden = 1) AS hidden FROM tracks',
  ).first();
  const { results: approvals } = await env.DB.prepare(
    `SELECT p.id, p.title, p.performer, p.duration, p.file_size, p.from_chat_id,
            t.title AS existing_title, t.performer AS existing_performer,
            t.duration AS existing_duration, t.file_size AS existing_size
     FROM pending_ingests p
     LEFT JOIN tracks t ON t.source_key = p.suspected_of
     WHERE p.status = 'awaiting_approval' AND p.expires_at > unixepoch() ORDER BY p.expires_at`,
  ).all().catch(() => ({ results: [] }));
  return json({
    approvals,
    imports: results.map((job) => ({
      source: job.source_chat_id, status: job.status,
      scanned: jobScanned(job), last_id: job.last_id,
      percent: jobPercent(job),
      added: job.added, hidden: job.copied_hidden,
      awaiting: job.awaiting_approval, duplicates: job.skipped_exact,
      non_song: job.skipped_non_audio, failed: job.failed,
      created_at: job.created_at, updated_at: job.updated_at,
    })),
    library: { visible: statsRow?.visible || 0, hidden: statsRow?.hidden || 0 },
    channels: (await (await listChannels(env, true)).json()).channels,
  }, 200, { 'cache-control': 'private, no-store' });
}

async function safeEqual(a, b) {
  const digest = async (value) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  const [da, db] = await Promise.all([digest(a), digest(b)]);
  let diff = 0;
  for (let i = 0; i < da.length; i++) diff |= da[i] ^ db[i];
  return diff === 0;
}

// ---------- Helpers ----------

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'public, max-age=60, stale-while-revalidate=86400',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'content-security-policy':
        "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'",
    },
  });
}

function escapeLike(value) {
  return String(value).replace(/[%_\\]/g, '\\$&');
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
      ...extraHeaders,
    },
  });
}
