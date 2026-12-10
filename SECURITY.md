# Security

- Never commit secrets (`BOT_TOKEN`, `WEBHOOK_SECRET`, `ADMIN_SECRET`,
  `INSTALLER_KEY`) or personal `wrangler.toml` files; they are gitignored.
  Set secrets with `wrangler secret put`.
- Only the configured owner can add channels, delete songs, or decide
  suspected duplicates. Bot commands work in private chat only.
- Webhooks are verified with a secret token, and channel management needs
  the signed private settings link from the bot.
- In the installer bot, token messages are deleted from the chat
  immediately. A user's bot token is not stored after setup; their
  Cloudflare token is kept only AES-GCM encrypted, for mandatory
  auto-updates.
- The installer's database is separate from every player's database and
  holds only installer-user information.
- If you find a security issue, please open a private report through
  GitHub's "Report a vulnerability" flow instead of a public issue.
