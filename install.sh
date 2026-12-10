#!/usr/bin/env bash
# Telegram Music Player — one-command installer.
# Asks for your bot token + Telegram ID, then creates the D1 database,
# sets secrets, deploys the Worker and registers the Telegram webhook.
set -euo pipefail
cd "$(dirname "$0")"

say()  { printf '\n==> %s\n' "$*"; }
fail() { printf '\nError: %s\n' "$*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || fail "Node.js is required. Install it from https://nodejs.org and run this again."
command -v npx  >/dev/null 2>&1 || fail "npx is required (it comes with Node.js)."
command -v curl >/dev/null 2>&1 || fail "curl is required."
[ -f schema.sql ] && [ -f wrangler.toml.example ] || fail "Run this from the telegram-music-player folder."

WRANGLER="npx --yes wrangler@4"

say "Telegram Music Player installer"
echo "You need: a bot from @BotFather and a free Cloudflare account."
echo

# --- Ask ---------------------------------------------------------------
printf 'Bot token (from @BotFather, hidden): '
read -rs BOT_TOKEN; echo
[ -n "$BOT_TOKEN" ] || fail "Bot token is empty."

printf 'Your numeric Telegram user ID: '
read -r OWNER_ID
case "$OWNER_ID" in ''|*[!0-9]*) fail "Owner ID must be numbers only.";; esac

printf 'Worker name [telegram-music-player]: '
read -r WORKER_NAME
WORKER_NAME="${WORKER_NAME:-telegram-music-player}"
case "$WORKER_NAME" in *[!a-z0-9-]*) fail "Worker name: lowercase letters, numbers and dashes only.";; esac

gen_secret() {
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex 32;
  else node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"; fi
}
WEBHOOK_SECRET="$(gen_secret)"
ADMIN_SECRET="$(gen_secret)"

# --- Cloudflare login --------------------------------------------------
if ! $WRANGLER whoami >/dev/null 2>&1; then
  say "Logging in to Cloudflare (browser will open)"
  $WRANGLER login || fail "Cloudflare login failed."
fi

# --- D1 database (reuse if it already exists) --------------------------
say "Creating D1 database '$WORKER_NAME'"
DB_ID=""
CREATE_OUT="$($WRANGLER d1 create "$WORKER_NAME" 2>&1 || true)"
DB_ID="$(printf '%s' "$CREATE_OUT" | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -n1 || true)"
if [ -z "$DB_ID" ]; then
  LIST_JSON="$($WRANGLER d1 list --json 2>/dev/null || true)"
  DB_ID="$(printf '%s' "$LIST_JSON" | WORKER_NAME="$WORKER_NAME" node -e '
    let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
      try{const db=JSON.parse(s).find(x=>x.name===process.env.WORKER_NAME);
        if(db)process.stdout.write(db.uuid||db.id||"");}catch(e){}});' || true)"
fi
[ -n "$DB_ID" ] || fail "Could not create or find the D1 database. Output: $CREATE_OUT"
echo "Database ID: $DB_ID"

say "Applying schema"
$WRANGLER d1 execute "$WORKER_NAME" --remote --file schema.sql >/dev/null \
  || fail "Applying schema.sql failed."

# --- wrangler.toml -----------------------------------------------------
say "Writing wrangler.toml"
sed -e "s/^name = .*/name = \"$WORKER_NAME\"/" \
    -e "s/^database_name = .*/database_name = \"$WORKER_NAME\"/" \
    -e "s/^database_id = .*/database_id = \"$DB_ID\"/" \
    -e "s/^OWNER_ID = .*/OWNER_ID = \"$OWNER_ID\"/" \
    wrangler.toml.example > wrangler.toml

# --- Secrets (piped, never printed) ------------------------------------
say "Setting secrets"
printf '%s' "$BOT_TOKEN"      | $WRANGLER secret put BOT_TOKEN      >/dev/null || fail "Setting BOT_TOKEN failed."
printf '%s' "$WEBHOOK_SECRET" | $WRANGLER secret put WEBHOOK_SECRET >/dev/null || fail "Setting WEBHOOK_SECRET failed."
printf '%s' "$ADMIN_SECRET"   | $WRANGLER secret put ADMIN_SECRET   >/dev/null || fail "Setting ADMIN_SECRET failed."

# --- Deploy ------------------------------------------------------------
say "Deploying"
DEPLOY_OUT="$($WRANGLER deploy 2>&1)" || { printf '%s\n' "$DEPLOY_OUT"; fail "Deploy failed."; }
WORKER_URL="$(printf '%s' "$DEPLOY_OUT" | grep -oE 'https://[a-z0-9.-]+\.workers\.dev' | head -n1 || true)"
[ -n "$WORKER_URL" ] || { printf '%s\n' "$DEPLOY_OUT"; fail "Could not find the worker URL in deploy output."; }

# --- Telegram webhook --------------------------------------------------
say "Registering Telegram webhook"
WEBHOOK_OUT="$(curl -s "https://api.telegram.org/bot${BOT_TOKEN}/setWebhook" \
  -d "url=${WORKER_URL}/webhook" \
  -d "secret_token=${WEBHOOK_SECRET}" \
  -d 'allowed_updates=["channel_post","edited_channel_post","message","callback_query"]')"
unset BOT_TOKEN WEBHOOK_SECRET ADMIN_SECRET
case "$WEBHOOK_OUT" in
  *'"ok":true'*) ;;
  *) fail "Telegram webhook failed: $WEBHOOK_OUT" ;;
esac

say "Done!"
echo "Player: $WORKER_URL"
echo
echo "Next steps:"
echo "1. Add your bot as admin in your music channel."
echo "2. Send /setup to your bot and follow the steps."
echo "3. Send /settings to your bot to open website settings."
