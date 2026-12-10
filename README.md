# Telegram Music Player

**Turn a Telegram channel into a public web music player.**

[فارسی](README_fa.md)

Forward a song to your bot and it appears in your channel and on your
player. Give the bot a channel ID and it imports every song from that
channel. No MTProto session, no VPS, no file hosting bill: songs stay in
Telegram, a Cloudflare Worker serves the player, and D1 stores only song
metadata.

## How it works

```text
You ──forward a song──▶ Bot ──copy──▶ Your music channel ──index──▶ Player
You ──channel ID──────▶ Bot ──import all songs, in batches───────▶ Player
Anyone with the player link ──listen in the browser, no login─────▶ Player
```

- **Single song:** forward any post to the bot, or send it a `t.me/...`
  post link. The bot copies it into your channel without a forward tag.
- **Whole channel:** send the bot a channel ID (`-1001234567890`), an
  `@username`, or a channel link. Every song is imported automatically in
  batches of 50 posts, resuming where it left off. `/imports` shows
  progress, `/cancelimport` stops it.
- **Bot menu:** `/menu` (or `/start`) shows buttons for adding a channel,
  import status, cancel, backfill, and stats. `/addchannel` asks for the
  channel, then imports it. Ordinary bot replies delete themselves after
  2 minutes; approval requests stay until you decide.
- **Player:** public, English, mobile-first. Search, covers,
  next/previous, shuffle, repeat, seeking, and lock-screen controls
  (MediaSession). Anyone with the link can listen; only you can add songs.

## Duplicate protection

Duplicates are checked in layers, before anything is copied:

1. **Same source post** (forward origin or post link) — skipped.
2. **Same file** (`file_unique_id`, with a unique database index), even
   forwarded from a different channel — skipped.
3. **Same song already in flight** or awaiting approval — skipped.
4. **Suspected duplicate** by song info — normalized title/performer
   (including Persian/Arabic letter variants), duration, and size. These
   are **never added automatically**: the bot shows the new and existing
   song info with **Add anyway / Skip** buttons and waits for your decision.

Link posts are inspected in a private dump chat before copying, so a
duplicate never enters your channel.

## Limitations

- Songs over **20 MB** are copied to the channel but hidden in the player:
  the hosted Telegram Bot API cannot download files larger than that.
- Copying from a **private** source channel requires the bot to be an
  admin there. For a public channel the bot tries without admin rights.
- Whole-channel import scans post IDs in order; very large channels take
  a while at one batch per minute.

## Quick start

You need: a Telegram bot, a music channel, and a free Cloudflare account.

1. Create a bot with [@BotFather](https://t.me/BotFather) and add it as an
   admin to your music channel, with permission to post messages.
2. Clone this repo and create the D1 database:

   ```sh
   npx wrangler d1 create telegram-music-player
   npx wrangler d1 execute telegram-music-player --remote --file schema.sql
   ```

3. Copy `wrangler.toml.example` to `wrangler.toml` and fill in
   `database_id`, `TARGET_CHANNEL_ID` (your channel's numeric ID),
   `OWNER_ID` (your numeric Telegram user ID), and optionally
   `DUMP_CHAT_ID`.
4. Set the secrets — never commit them:

   ```sh
   npx wrangler secret put BOT_TOKEN
   npx wrangler secret put WEBHOOK_SECRET
   npx wrangler secret put ADMIN_SECRET
   ```

5. Deploy and register the webhook:

   ```sh
   npx wrangler deploy
   curl "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
     -d "url=https://<WORKER_URL>/webhook" \
     -d "secret_token=<WEBHOOK_SECRET>" \
     -d 'allowed_updates=["channel_post","edited_channel_post","message","callback_query"]'
   ```

6. Forward a song to your bot, or send it a channel ID to import a whole
   channel. Open your Worker URL to use the player.

### Configuration

| Name | Kind | Meaning |
| --- | --- | --- |
| `BOT_TOKEN` | secret | Bot token from BotFather |
| `WEBHOOK_SECRET` | secret | Shared secret Telegram sends with each webhook |
| `ADMIN_SECRET` | secret | Protects the `/api/backfill` and `/api/migrate` endpoints |
| `TARGET_CHANNEL_ID` | var | Numeric ID of your music channel |
| `OWNER_ID` | var | Your numeric Telegram user ID; only you can feed the bot |
| `DUMP_CHAT_ID` | var | Private chat used to inspect posts; defaults to your bot chat |
| `DELETE_DUPLICATES` | var | `1` auto-deletes exact-duplicate posts made directly in the channel |

## Development

```sh
npm test        # unit tests for track extraction and duplicate logic
npm run check   # syntax check
```

The Worker is plain JavaScript with no dependencies:
`src/worker.js` (routing, ingestion, streaming), `src/tracks.js`
(track extraction and duplicate detection), `src/pages.js` (player UI).

## Security

- Only the owner can add songs or approve suspected duplicates.
- The bot token never reaches the browser; audio is proxied by the Worker.
- Webhooks are verified with a secret token; admin endpoints need
  `ADMIN_SECRET`.
- No MTProto user session is involved, so there is no account session to leak.

## License

[MIT](LICENSE)
