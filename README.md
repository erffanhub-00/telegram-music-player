# Telegram Music Player

**Turn your Telegram channels into a web music player.**

> [فارسی](README_fa.md)
>
> **Live site:** https://telegram-music-player.erffanhub.workers.dev

Make the bot an admin in a channel and its songs appear in the player,
indexed in place — nothing is copied or forwarded. No MTProto session, no
VPS, no file-hosting bill: songs stay in Telegram, a Cloudflare Worker
serves the player, and D1 stores only song metadata.

## How it works

- **Add a channel:** in the bot (`/menu` → Add channel) or in the website
  Settings tab, give the channel ID (`-1001234567890`), `@username`, or a
  post link. The bot must be an admin in that channel. It finds the last
  post itself and indexes every song, showing live progress with a
  percentage in both the bot and the website.
- **Categories:** each channel is its own category in the player.
- **New songs:** posts added to an admin channel appear automatically.
  Channels are also re-checked on a per-channel schedule (default every
  6 hours, configurable in Settings) — incremental scans only read new
  posts, and songs whose post was deleted are hidden automatically.
- **Single song:** forward a post to the bot or send a `t.me/...` link.
- **Player:** public and mobile-first, with search, covers, playlists,
  favorites, queue, shuffle, repeat, seeking, download, view-in-channel,
  and lock-screen controls. Anyone with the link can listen; only the
  owner manages channels. Installable as a PWA.
- **Settings tab:** add/remove channels, per-channel auto-scan interval,
  scan now / full rescan, import history, and duplicate decisions.
  Unlock it with the private link the bot sends for `/settings`
  (valid 24 hours).

## Duplicate protection

1. **Same source post** — skipped.
2. **Same file** (`file_unique_id`), even from a different channel — skipped.
3. **Same song already in flight** or awaiting approval — skipped.
4. **Suspected duplicate** by normalized title/performer (including
   Persian/Arabic variants), duration, and size — never added
   automatically; you decide with **Add anyway / Skip** in the bot or in
   the website Settings.

## Limitations

- Songs over **20 MB** stay hidden in the player: the hosted Telegram
  Bot API cannot download files larger than that.
- The bot must be an **admin** in every channel it indexes.
- Playback streams from Telegram; the browser caches songs for 7 days.

## Quick start

You need a Telegram bot and a free Cloudflare account.

1. Create a bot with [@BotFather](https://t.me/BotFather) and add it as an
   admin to your music channel.
2. Clone this repo and create the D1 database:

   ```sh
   npx wrangler d1 create telegram-music-player
   npx wrangler d1 execute telegram-music-player --remote --file schema.sql
   ```

3. Copy `wrangler.toml.example` to `wrangler.toml` and fill in
   `database_id` and `OWNER_ID` (your numeric Telegram user ID).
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

6. Send `/settings` to your bot, open the private link, and add your
   channel in the Settings tab — or use `/menu` in the bot.

### Configuration

| Name | Kind | Meaning |
| --- | --- | --- |
| `BOT_TOKEN` | secret | Bot token from BotFather |
| `WEBHOOK_SECRET` | secret | Shared secret Telegram sends with each webhook |
| `ADMIN_SECRET` | secret | Signs website-settings links and protects admin APIs |
| `OWNER_ID` | var | Your numeric Telegram user ID; only you can manage |
| `DUMP_CHAT_ID` | var | Private chat used to inspect posts; defaults to your bot chat |

## Development

```sh
npm test        # unit tests
npm run check   # syntax check
```

Plain JavaScript, no dependencies: `src/worker.js` (bot, API, streaming),
`src/tracks.js` (extraction and duplicate detection), `src/pages.js` (UI).

## Security

- Only the owner can add channels or decide suspected duplicates.
- The bot token never reaches the browser; audio is proxied by the Worker.
- Webhooks are verified with a secret token; settings need a signed link.
- No MTProto user session, so there is no account session to leak.

## License

[MIT](LICENSE)

---

## Me
[![Telegram](https://img.shields.io/badge/Telegram-erffan__hub-blue?style=for-the-badge&logo=telegram)](https://t.me/erffan_hub)
[![Twitter](https://img.shields.io/badge/Twitter-@Erffanhub__00-000000?style=for-the-badge&logo=x&logoColor=white)](https://x.com/Erffanhub_00)
[![Gist](https://img.shields.io/badge/Gist-Profile-000000?style=for-the-badge&logo=github)](https://gist.github.com/erffanhub-00)
[![Github](https://img.shields.io/badge/Github-Profile-000000?style=for-the-badge&logo=github)](https://github.com/erffanhub-00)
