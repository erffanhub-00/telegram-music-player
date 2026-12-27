![Music Player](assets/banner-jellykit.svg)

# Telegram Music Player

> [فارسی](README_fa.md)

**Your Telegram channels, as a personal web music player.**

>
> **Get yours:** [@music_player_installer_bot](https://t.me/music_player_installer_bot)
>
> **Live example:** https://telegram-music-player.erffanhub.workers.dev

Make your bot an admin in a music channel and its songs appear in your
player, indexed in place — nothing is copied or forwarded between
channels. The songs stay in Telegram; a Cloudflare Worker serves the
player and D1 stores only song metadata. No VPS, no MTProto session,
no file-hosting bill.

## Get your own player

Everyone gets a fully separate setup: your own bot, your own Cloudflare
account, your own database. The installer bot builds it for you:

1. Create your bot with [@BotFather](https://t.me/BotFather) and copy its token.
2. Open [@music_player_installer_bot](https://t.me/music_player_installer_bot)
   and send `/start`.
3. Send your bot token, your Cloudflare account ID, and a Cloudflare API
   token (the installer explains exactly which permissions it needs).
   Token messages are deleted from the chat right away.
4. The installer creates your database and Worker on **your** account,
   registers the webhook, and sends you your personal player link.
5. Make your bot an admin in your music channel and add the channel —
   from the bot menu or the player's Settings tab.

Updates are automatic and mandatory for everyone: when a new version is
published, the installer redeploys it to your Worker. Your Cloudflare
token is kept AES-GCM encrypted for this; your bot token is never stored
after setup.

## Player

- **Channels as categories** — each channel is its own category, shown by
  its real title with its song count.
- **Instant search** over title, performer, caption, and file name, with
  Persian/Arabic-aware normalization. Captions are searchable, never shown
  in the list.
- **Full controls** — play/pause, previous/next, ±10 seconds, seek,
  shuffle, repeat (off/all/one), speed, volume, favorites, playlists,
  queue, download as file, view in Telegram channel, delete song,
  keyboard shortcuts, and lock-screen controls (MediaSession).
- **Auto-resume** — remembers the song and position and picks up where
  you left off; if the browser blocks autoplay, a resume button and an
  optional notification with a Play button bring the music back. Handy
  with a car Bluetooth module.
- **Cache tab** — played songs are cached on the device, so replays are
  instant and use no data. See total and per-channel cached songs and
  size, clear per song, per channel, or everything, or turn caching off.
- **Settings tab** — add/remove channels, scan new songs or full rescan,
  per-channel auto-scan interval, import history, and duplicate
  decisions. Channel management opens from the private link your bot
  sends for `/settings` (valid 24 hours, once per device).
- **Installable PWA** — add it to the home screen and use it like an app.

Anyone with your player link can listen; only you manage channels.

## Indexing and duplicates

- New posts in any channel where your bot is admin are indexed
  automatically. Existing songs are scanned in place with live progress
  and a percentage, in the bot and on the website.
- Forward a song or send a `t.me/...` post link to add a single song.
- Channels are re-checked on their own schedule (default every 6 hours,
  configurable per channel) with incremental scans, plus one automatic
  full scan a day. Songs whose post was deleted are hidden automatically.
- **Duplicate protection** is layered: exact source post, exact file,
  in-flight reservation, then song-info similarity (normalized
  title/performer, duration, size). Every suspected duplicate waits for
  your **Add anyway / Skip** decision — in the bot or in Settings —
  including the same song arriving from two different channels.
- Songs over 20 MB cannot be streamed through the Telegram Bot API, so
  they are stored hidden and never listed.

## Architecture

| Piece | What it does |
| --- | --- |
| Your bot | Indexes songs in place in channels where it is admin |
| Your Worker (`src/worker.js`) | Player, API, streaming proxy, bot webhook, scans |
| Your D1 (`schema.sql`) | Song metadata only — never the audio |
| Installer bot (`installer/`) | Builds each user's setup and redeploys updates |

The installer's own database is separate and holds only clean
installer-user information; every player's music database lives on that
user's own account. Databases never mix.

The code is plain JavaScript with no dependencies, and it is frugal with
Cloudflare requests: idle cron minutes cost one cheap D1 read and no
writes, API responses carry ETag/Cache-Control, and Settings polls only
while open and visible — free-plan limits fill slowly.

## Run your own installer (operators)

You only need this if you want to operate an installer bot yourself;
regular users just talk to [@music_player_installer_bot](https://t.me/music_player_installer_bot).

1. Create an installer bot with @BotFather.
2. Create its database and apply the schema:

   ```sh
   npx wrangler d1 create telegram-music-player-installer
   npx wrangler d1 execute telegram-music-player-installer --remote --file installer/schema.sql
   ```

3. Copy `installer/wrangler.toml.example` to `installer/wrangler.toml` and
   fill in the database ID.
4. Set the secrets (never commit them):

   ```sh
   cd installer
   npx wrangler secret put BOT_TOKEN        # installer bot token
   npx wrangler secret put WEBHOOK_SECRET   # any long random string
   npx wrangler secret put INSTALLER_KEY    # openssl rand -base64 32
   npx wrangler deploy
   ```

5. Register the webhook once:

   ```sh
   curl -X POST https://<installer-url>/setup -H "x-setup-secret: <WEBHOOK_SECRET>"
   ```

A player can also be deployed manually without the installer: copy
`wrangler.toml.example` to `wrangler.toml`, set `OWNER_ID`, create the
`telegram-music-player` D1 database, apply `schema.sql`, set the
`BOT_TOKEN`, `WEBHOOK_SECRET`, and `ADMIN_SECRET` secrets, deploy, and
register the bot webhook to `https://<worker-url>/webhook` with the same
secret.

## Development

```sh
npm test        # unit tests
npm run check   # syntax check, including the inline player script
```

- `src/worker.js` — bot, API, streaming, scans
- `src/tracks.js` — track extraction and duplicate detection
- `src/pages.js` — player, Cache, and Settings UI
- `installer/worker.js` — installer bot and mandatory auto-updates

## Security

- Only the owner can add channels, delete songs, or decide suspected
  duplicates; bot commands work in private chat only.
- Bot tokens never reach the browser; audio is proxied by the Worker.
- Webhooks are verified with a secret token; channel management needs
  the signed private settings link.
- Token messages in the installer chat are deleted immediately. The
  user's bot token is not stored after setup; the Cloudflare token is
  kept only AES-GCM encrypted, for mandatory updates.
- No MTProto user session, so there is no account session to leak.

## License

[MIT](LICENSE)

---

## Me
[![Telegram](https://img.shields.io/badge/Telegram-erffan__hub-blue?style=for-the-badge&logo=telegram)](https://t.me/erffan_hub)
[![Twitter](https://img.shields.io/badge/Twitter-@Erffanhub__00-000000?style=for-the-badge&logo=x&logoColor=white)](https://x.com/Erffanhub_00)
[![Gist](https://img.shields.io/badge/Gist-Profile-000000?style=for-the-badge&logo=github)](https://gist.github.com/erffanhub-00)
[![Github](https://img.shields.io/badge/Github-Profile-000000?style=for-the-badge&logo=github)](https://github.com/erffanhub-00)
