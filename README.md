# Telegram Music Player

**Turn your Telegram channels into a web music player.**

> [فارسی](README_fa.md)
>
> **Live site:** https://telegram-music-player.erffanhub.workers.dev
>
> **Get your own:** [@music_player_installer_bot](https://t.me/music_player_installer_bot)
> builds a personal player for you on your own Cloudflare account.

Make the bot an admin in a channel and its songs appear in the player,
indexed in place — nothing is copied or forwarded between channels. No
MTProto session, no VPS, no file-hosting bill: the songs stay in Telegram,
a Cloudflare Worker serves the player, and D1 stores only song metadata.

## Features

- **Channels as categories** — every indexed channel is its own category
  in the player, shown by its real title.
- **Automatic indexing** — new posts in any channel where the bot is admin
  appear in the player by themselves.
- **Smart scanning** — each channel is re-checked on its own schedule
  (default every 6 hours, configurable per channel). Scans are
  incremental: they resume from the last scanned post instead of reading
  the whole channel again. A full scan runs automatically once a day, and
  songs whose post was deleted from the channel are hidden automatically.
- **Duplicate protection** — layered checks (below); suspected duplicates
  are never added until the owner approves them.
- **Player** — public and mobile-first: instant search, covers,
  playlists, favorites, queue, shuffle, repeat, seeking, speed, download,
  view-in-channel, delete song, and lock-screen controls (MediaSession).
  Anyone with the link can listen; only the owner manages channels.
- **Cache tab** — songs you play are cached on the device, so replays are
  instant and use no data. The Cache tab shows how many songs and how much
  space is cached, broken down per channel, with per-song, per-channel,
  and full clear controls plus an on/off toggle.
- **Settings tab** — add/remove channels, per-channel auto-scan interval,
  scan new songs / full rescan, import history, and duplicate decisions.
  Channel management opens from the private link the bot sends for
  `/settings` (valid 24 hours, once per device).
- **Frugal by design** — idle cron minutes cost one cheap D1 read and no
  writes, API responses carry ETag/Cache-Control, and the player polls
  Settings only while it is open and visible, so free-plan limits fill slowly.
- **Installable PWA** — add it to the home screen and use it like an app.
- **Auto-resume** — the player remembers the song and position and resumes
  where you left off; if the browser blocks autoplay, a resume button and
  an optional notification with a Play button bring the music back. Handy
  with a car Bluetooth module.
- **Simple bot** — a clean menu with three buttons: Add channel, Status,
  Settings. Forward a song or send a `t.me/...` post link to add a single
  song; ordinary bot replies delete themselves to keep the chat tidy.

## How it works

1. Add the bot as an **admin** to your music channel.
2. Give the bot (or the website Settings tab) the channel ID
   (`-1001234567890`), `@username`, or a post link from it.
3. The bot finds the last post itself and indexes every song in place,
   showing live progress with a percentage in the bot and on the website.
4. From then on, new songs, periodic re-checks, the daily full scan, and
   deleted-song detection all happen automatically.

## Duplicate protection

Duplicates are checked in layers, before anything is indexed:

1. **Same source post** (forward origin or post link) — skipped.
2. **Same file** (`file_unique_id`, with a unique database index), even
   from a different channel — skipped.
3. **Same song already in flight** or awaiting approval — skipped.
4. **Suspected duplicate** by song info — normalized title/performer
   (including Persian/Arabic letter variants), duration, and size. These
   are **never added automatically**: you decide with **Add anyway /
   Skip** in the bot or in the website Settings.

## Limitations

- Songs over **20 MB** stay hidden in the player: the hosted Telegram
  Bot API cannot download files larger than that.
- The bot must be an **admin** in every channel it indexes.
- Playback streams from Telegram through the Worker; played songs are
  cached on the device (manageable in the Cache tab).

## Quick start

You need a Telegram bot and a free Cloudflare account.

### Installer bot (recommended, no computer needed)

The live installer bot [@music_player_installer_bot](https://t.me/music_player_installer_bot) builds everything for you inside Telegram: send it
your bot token, your Cloudflare Account ID, and a Cloudflare API token
(Workers Scripts Edit + D1 Edit), and it creates the D1 database,
deploys the Worker on your account, sets the secrets and cron, and
registers the webhook. Automatic updates are mandatory for everyone:
it keeps your Cloudflare token AES-GCM encrypted and redeploys your
player automatically whenever a new version lands on GitHub
(`/update` updates on demand). Token messages are deleted from the chat,
and your bot token is never stored after setup.

Every user is fully separate: their own bot, Worker, and database on
their own Cloudflare account — nothing runs on the operator's account
except the installer bot itself. The installer code lives in
[`installer/`](installer/) if you want to run your own.
Databases never mix: the installer keeps only clean user info
(`installer_users`: Telegram ID, username, first name, player URL,
install/update times) in its own D1 named
`telegram-music-player-installer` on the operator's account, while each
user's songs live in a separate `telegram-music-player` D1 on that
user's own Cloudflare account.

### One-command installer script

Create a bot with [@BotFather](https://t.me/BotFather), clone this repo,
then run the installer. It asks for your bot token and Telegram ID and
does everything else: D1 database, secrets, deploy, and webhook.

```sh
./install.sh        # Linux / macOS
.\install.ps1       # Windows PowerShell
```

Then add the bot as admin in your channel and send `/setup` to it.

### Manual setup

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
npm run check   # syntax check (including the inline player script)
```

Plain JavaScript, no dependencies: `src/worker.js` (bot, API, streaming),
`src/tracks.js` (track extraction and duplicate detection),
`src/pages.js` (player, Cache, and Settings UI).

## Security

- Only the owner can add channels, delete songs, or decide suspected
  duplicates.
- The bot token never reaches the browser; audio is proxied by the Worker.
- Webhooks are verified with a secret token; channel management needs the
  signed private settings link.
- No MTProto user session, so there is no account session to leak.

## License

[MIT](LICENSE)

---

## Me
[![Telegram](https://img.shields.io/badge/Telegram-erffan__hub-blue?style=for-the-badge&logo=telegram)](https://t.me/erffan_hub)
[![Twitter](https://img.shields.io/badge/Twitter-@Erffanhub__00-000000?style=for-the-badge&logo=x&logoColor=white)](https://x.com/Erffanhub_00)
[![Gist](https://img.shields.io/badge/Gist-Profile-000000?style=for-the-badge&logo=github)](https://gist.github.com/erffanhub-00)
[![Github](https://img.shields.io/badge/Github-Profile-000000?style=for-the-badge&logo=github)](https://github.com/erffanhub-00)
