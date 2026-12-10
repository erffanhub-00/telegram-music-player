# Security

- Never commit `BOT_TOKEN`, `WEBHOOK_SECRET`, or `ADMIN_SECRET`. Set them
  with `wrangler secret put`.
- `wrangler.toml` is gitignored because it contains your channel and user
  IDs; commit only `wrangler.toml.example`.
- Only the configured owner can add songs or approve suspected duplicates.
- If you find a security issue, please open a private report through
  GitHub's "Report a vulnerability" flow instead of a public issue.
