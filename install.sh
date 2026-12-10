#!/usr/bin/env bash
# Telegram Music Player — one-command installer.
# Asks for your bot token + Telegram ID, then creates the D1 database,
# deploys the Worker, sets secrets and registers the Telegram webhook.
set -euo pipefail
cd "$(dirname "$0")"

say()  { printf '\n==> %s\n' "$*"; }
fail() { printf '\nError: %s\n' "$*" >&2; exit 1; }
trim() { local s="$1"; s="${s#"${s%%[![:space:]]*}"}"; s="${s%"${s##*[![:space:]]}"}"; printf '%s' "$s"; }

BOT_TOKEN=""; WEBHOOK_SECRET=""; ADMIN_SECRET=""
trap 'unset BOT_TOKEN WEBHOOK_SECRET ADMIN_SECRET' EXIT

command -v node >/dev/null 2>&1 || fail "Node.js is required. Install it from https://nodejs.org and run this again."
command -v npx  >/dev/null 2>&1 || fail "npx is required (it comes with Node.js)."
command -v curl >/dev/null 2>&1 || fail "curl is required."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
[ "$NODE_MAJOR" -ge 20 ] 2>/dev/null || fail "Node.js 20 or newer is required (found $(node --version 2>/dev/null || echo unknown))."
[ -f schema.sql ] && [ -f wrangler.toml.example ] || fail "Run this from the telegram-music-player folder."

WRANGLER="npx --yes wrangler@4"

say "Telegram Music Player installer"
echo "You need: a bot from @BotFather and a free Cloudflare account."
echo

# --- Ask ---------------------------------------------------------------
printf 'Bot token (from @BotFather, hidden): '
read -rs BOT_TOKEN; echo
BOT_TOKEN="$(trim "$BOT_TOKEN")"
[ -n "$BOT_TOKEN" ] || fail "Bot token is empty."
case "$BOT_TOKEN" in
  *[!0-9A-Za-z:_-]*) fail "That does not look like a bot token." ;;
esac
case "$BOT_TOKEN" in
  [0-9]*:[A-Za-z0-9_-]*) ;;
  *) fail "That does not look like a bot token (it looks like 123456789:AA...)." ;;
esac

# Validate the token before changing anything on Cloudflare. The token is
# fed to curl via stdin config so it never appears in the process list.
say "Checking bot token"
GETME_OUT="$(printf 'url = "https://api.telegram.org/bot%s/getMe"\n' "$BOT_TOKEN" \
  | curl -s --max-time 15 -K - || true)"
case "$GETME_OUT" in
  *'"ok":true'*) ;;
  *) fail "Telegram rejected that bot token. Check it in @BotFather and run this again." ;;
esac

printf 'Your numeric Telegram user ID: '
read -r OWNER_ID
OWNER_ID="$(trim "$OWNER_ID")"
case "$OWNER_ID" in ''|*[!0-9]*) fail "Owner ID must be numbers only.";; esac
[ "${#OWNER_ID}" -le 20 ] || fail "Owner ID is too long."

printf 'Worker name [telegram-music-player]: '
read -r WORKER_NAME
WORKER_NAME="$(trim "$WORKER_NAME")"
WORKER_NAME="${WORKER_NAME:-telegram-music-player}"
# Cloudflare Worker/D1 names: lowercase, digits, dashes, no leading or
# trailing dash, at most 63 characters.
if ! printf '%s' "$WORKER_NAME" | grep -Eq '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'; then
  fail "Worker name: lowercase letters, numbers and dashes only, not starting or ending with a dash."
fi
[ "$WORKER_NAME" != "telegram-music-player-installer" ] \
  || fail "That name is reserved for the installer bot; pick another worker name."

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

# --- wrangler.toml (before schema/deploy so wrangler targets this DB) --
# Preserve optional vars from an existing wrangler.toml on re-runs instead
# of silently resetting them to the example's values.
preserved_var() {
  [ -f wrangler.toml ] || return 0
  grep -E "^$1 = " wrangler.toml 2>/dev/null | head -n1 \
    | sed -E 's/^[^=]*= *"([^"]*)".*/\1/' || true
}
DUMP_CHAT_ID="$(preserved_var DUMP_CHAT_ID)"
TARGET_CHANNEL_ID="$(preserved_var TARGET_CHANNEL_ID)"
DELETE_DUPLICATES="$(preserved_var DELETE_DUPLICATES)"
case "$DUMP_CHAT_ID" in *[!0-9-]*) DUMP_CHAT_ID="";; esac
case "$TARGET_CHANNEL_ID" in *[!0-9-]*) TARGET_CHANNEL_ID="";; esac
case "$DELETE_DUPLICATES" in ''|0|1) ;; *) DELETE_DUPLICATES="";; esac

say "Writing wrangler.toml"
sed -e "s/^name = .*/name = \"$WORKER_NAME\"/" \
    -e "s/^database_name = .*/database_name = \"$WORKER_NAME\"/" \
    -e "s/^database_id = .*/database_id = \"$DB_ID\"/" \
    -e "s/^OWNER_ID = .*/OWNER_ID = \"$OWNER_ID\"/" \
    -e "s/^DUMP_CHAT_ID = .*/DUMP_CHAT_ID = \"$DUMP_CHAT_ID\"/" \
    wrangler.toml.example > wrangler.toml.tmp
# Re-add preserved optional vars the example does not have.
for pair in "TARGET_CHANNEL_ID=$TARGET_CHANNEL_ID" "DELETE_DUPLICATES=$DELETE_DUPLICATES"; do
  key="${pair%%=*}"; value="${pair#*=}"
  if [ -n "$value" ] && ! grep -q "^$key = " wrangler.toml.tmp; then
    awk -v line="$key = \"$value\"" \
      '{ print } /^OWNER_ID = / { print line }' \
      wrangler.toml.tmp > wrangler.toml.tmp2 && mv wrangler.toml.tmp2 wrangler.toml.tmp
  fi
done
mv wrangler.toml.tmp wrangler.toml
# A sed pattern that silently stops matching must not deploy placeholders.
if grep -q 'REPLACE_WITH' wrangler.toml \
  || ! grep -q "^name = \"$WORKER_NAME\"$" wrangler.toml \
  || ! grep -q "^database_id = \"$DB_ID\"$" wrangler.toml \
  || ! grep -q "^OWNER_ID = \"$OWNER_ID\"$" wrangler.toml; then
  fail "Writing wrangler.toml failed; check wrangler.toml.example."
fi

say "Applying schema"
$WRANGLER d1 execute "$WORKER_NAME" --remote --file schema.sql >/dev/null \
  || fail "Applying schema.sql failed."

# --- Deploy, then secrets ----------------------------------------------
# `wrangler secret put` cannot set secrets on a Worker that does not exist
# yet (interactively it offers to create a placeholder; with piped stdin
# that prompt breaks the install), so deploy first. The webhook is only
# registered after the secrets are in place.
say "Deploying"
DEPLOY_OUT="$($WRANGLER deploy 2>&1)" || { printf '%s\n' "$DEPLOY_OUT"; fail "Deploy failed."; }
WORKER_URL="$(printf '%s' "$DEPLOY_OUT" | grep -oE 'https://[a-z0-9.-]+\.workers\.dev' | head -n1 || true)"
[ -n "$WORKER_URL" ] || { printf '%s\n' "$DEPLOY_OUT"; fail "Could not find the worker URL in deploy output. If your account has no workers.dev subdomain, register one under Workers & Pages, then run this again."; }

say "Setting secrets"
printf '%s' "$BOT_TOKEN"      | $WRANGLER secret put BOT_TOKEN      >/dev/null || fail "Setting BOT_TOKEN failed."
printf '%s' "$WEBHOOK_SECRET" | $WRANGLER secret put WEBHOOK_SECRET >/dev/null || fail "Setting WEBHOOK_SECRET failed."
printf '%s' "$ADMIN_SECRET"   | $WRANGLER secret put ADMIN_SECRET   >/dev/null || fail "Setting ADMIN_SECRET failed."

# --- Telegram webhook --------------------------------------------------
say "Registering Telegram webhook"
WEBHOOK_OUT="$({
  printf 'url = "https://api.telegram.org/bot%s/setWebhook"\n' "$BOT_TOKEN"
  printf 'data-urlencode = "url=%s/webhook"\n' "$WORKER_URL"
  printf 'data-urlencode = "secret_token=%s"\n' "$WEBHOOK_SECRET"
  printf 'data-urlencode = "allowed_updates=[\\"channel_post\\",\\"edited_channel_post\\",\\"message\\",\\"callback_query\\"]"\n'
} | curl -s --max-time 15 -K - || true)"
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
