# Telegram Music Player — one-command installer (PowerShell).
# Asks for your bot token + Telegram ID, then creates the D1 database,
# deploys the Worker, sets secrets and registers the Telegram webhook.
$ErrorActionPreference = 'Stop'
# Native commands (wrangler) report progress/failure on stderr and via
# exit codes; they must not become terminating PowerShell errors before
# the $LASTEXITCODE checks below can run.
if (Get-Variable PSNativeCommandUseErrorActionPreference -ErrorAction SilentlyContinue) {
  $PSNativeCommandUseErrorActionPreference = $false
}
Set-Location $PSScriptRoot

function Say($m) { Write-Host "`n==> $m" }
function Fail($m) { Write-Host "`nError: $m" -ForegroundColor Red; exit 1 }

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail "Node.js is required. Install it from https://nodejs.org and run this again." }
if (-not (Get-Command npx -ErrorAction SilentlyContinue)) { Fail "npx is required (it comes with Node.js)." }
$nodeMajor = 0
try { $nodeMajor = [int]((node -p 'process.versions.node.split(".")[0]') | Select-Object -First 1) } catch { }
if ($nodeMajor -lt 20) { Fail "Node.js 20 or newer is required." }
if (-not (Test-Path schema.sql) -or -not (Test-Path wrangler.toml.example)) { Fail "Run this from the telegram-music-player folder." }

function Wrangler {
  # Keep native stderr as plain output, not ErrorRecords, even on
  # Windows PowerShell 5.1 where 2>&1 + ErrorActionPreference Stop throws.
  $ErrorActionPreference = 'Continue'
  & npx --yes wrangler@4 @args
}

Say "Telegram Music Player installer"
Write-Host "You need: a bot from @BotFather and a free Cloudflare account.`n"

$secure = Read-Host "Bot token (from @BotFather, hidden)" -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  # BSTR is always UTF-16; PtrToStringAuto decodes as ANSI on Unix pwsh
  # and garbles the token there.
  $botToken = [Runtime.InteropServices.Marshal]::PtrToStringUni($bstr)
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  $secure.Dispose()
}
if ($botToken) { $botToken = $botToken.Trim() }
if (-not $botToken) { Fail "Bot token is empty." }
if ($botToken -notmatch '^\d+:[A-Za-z0-9_-]+$') { Fail "That does not look like a bot token (it looks like 123456789:AA...)." }

# Validate the token before changing anything on Cloudflare.
Say "Checking bot token"
try {
  $me = Invoke-RestMethod -Method Post -TimeoutSec 15 -Uri "https://api.telegram.org/bot$botToken/getMe"
} catch { Fail "Telegram rejected that bot token. Check it in @BotFather and run this again." }
if (-not $me.ok) { Fail "Telegram rejected that bot token. Check it in @BotFather and run this again." }

$ownerId = (Read-Host "Your numeric Telegram user ID").Trim()
if ($ownerId -notmatch '^\d{1,20}$') { Fail "Owner ID must be numbers only." }

$workerName = (Read-Host "Worker name [telegram-music-player]").Trim()
if (-not $workerName) { $workerName = 'telegram-music-player' }
# Cloudflare Worker/D1 names: lowercase, digits, dashes, no leading or
# trailing dash, at most 63 characters.
if ($workerName -notmatch '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$') {
  Fail "Worker name: lowercase letters, numbers and dashes only, not starting or ending with a dash."
}
if ($workerName -eq 'telegram-music-player-installer') {
  Fail "That name is reserved for the installer bot; pick another worker name."
}

function New-Secret {
  $bytes = New-Object byte[] 32
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  -join ($bytes | ForEach-Object { $_.ToString('x2') })
}
$webhookSecret = New-Secret
$adminSecret = New-Secret

Wrangler whoami *> $null
if ($LASTEXITCODE -ne 0) {
  Say "Logging in to Cloudflare (browser will open)"
  Wrangler login
  if ($LASTEXITCODE -ne 0) { Fail "Cloudflare login failed." }
}

Say "Creating D1 database '$workerName'"
$createOut = (Wrangler d1 create $workerName 2>&1 | Out-String)
$dbId = ([regex]::Match($createOut, '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}')).Value
if (-not $dbId) {
  $listJson = (Wrangler d1 list --json 2>$null | Out-String)
  if ($listJson.Trim()) {
    try {
      $list = $listJson | ConvertFrom-Json
      $db = $list | Where-Object { $_.name -eq $workerName } | Select-Object -First 1
      if ($db) { $dbId = if ($db.uuid) { $db.uuid } else { $db.id } }
    } catch { }
  }
}
if (-not $dbId) { Fail "Could not create or find the D1 database. Output: $createOut" }
Write-Host "Database ID: $dbId"

# Preserve optional vars from an existing wrangler.toml on re-runs instead
# of silently resetting them to the example's values.
function Get-PreservedVar($name, $pattern) {
  if (-not (Test-Path wrangler.toml)) { return '' }
  $line = Get-Content wrangler.toml | Where-Object { $_ -match "^$name = " } | Select-Object -First 1
  if ($line -match '^[^=]*= *"([^"]*)"') {
    $value = $Matches[1] # capture before the next -match overwrites $Matches
    if ($value -match $pattern) { return $value }
  }
  return ''
}
$dumpChatId = Get-PreservedVar 'DUMP_CHAT_ID' '^-?\d*$'
$targetChannelId = Get-PreservedVar 'TARGET_CHANNEL_ID' '^-?\d*$'
$deleteDuplicates = Get-PreservedVar 'DELETE_DUPLICATES' '^[01]?$'

Say "Writing wrangler.toml"
$lines = (Get-Content wrangler.toml.example) `
  -replace '^name = .*', "name = `"$workerName`"" `
  -replace '^database_name = .*', "database_name = `"$workerName`"" `
  -replace '^database_id = .*', "database_id = `"$dbId`"" `
  -replace '^OWNER_ID = .*', "OWNER_ID = `"$ownerId`"" `
  -replace '^DUMP_CHAT_ID = .*', "DUMP_CHAT_ID = `"$dumpChatId`""
# Re-add preserved optional vars the example does not have.
$extra = @()
if ($targetChannelId -and -not ($lines -match '^TARGET_CHANNEL_ID = ')) { $extra += "TARGET_CHANNEL_ID = `"$targetChannelId`"" }
if ($deleteDuplicates -and -not ($lines -match '^DELETE_DUPLICATES = ')) { $extra += "DELETE_DUPLICATES = `"$deleteDuplicates`"" }
if ($extra.Count) {
  $withExtra = @()
  foreach ($line in $lines) {
    $withExtra += $line
    if ($line -match '^OWNER_ID = ') { $withExtra += $extra }
  }
  $lines = $withExtra
}
$lines | Set-Content wrangler.toml -Encoding ascii
# A replace pattern that silently stops matching must not deploy placeholders.
$toml = Get-Content wrangler.toml -Raw
if ($toml -match 'REPLACE_WITH' `
  -or $toml -notmatch "(?m)^name = `"$workerName`"$" `
  -or $toml -notmatch "(?m)^database_id = `"$dbId`"$" `
  -or $toml -notmatch "(?m)^OWNER_ID = `"$ownerId`"$") {
  Fail "Writing wrangler.toml failed; check wrangler.toml.example."
}

Say "Applying schema"
Wrangler d1 execute $workerName --remote --file schema.sql *> $null
if ($LASTEXITCODE -ne 0) { Fail "Applying schema.sql failed." }

# Deploy before setting secrets: `wrangler secret put` cannot set secrets
# on a Worker that does not exist yet. The webhook is only registered
# after the secrets are in place.
Say "Deploying"
$deployOut = (Wrangler deploy 2>&1 | Out-String)
if ($LASTEXITCODE -ne 0) { Write-Host $deployOut; Fail "Deploy failed." }
$workerUrl = ([regex]::Match($deployOut, 'https://[a-z0-9.-]+\.workers\.dev')).Value
if (-not $workerUrl) {
  Write-Host $deployOut
  Fail "Could not find the worker URL in deploy output. If your account has no workers.dev subdomain, register one under Workers & Pages, then run this again."
}

Say "Setting secrets"
# Pipe directly to npx: pipeline input to a PowerShell function is NOT
# forwarded to the native command inside it, so `$botToken | Wrangler ...`
# would leave wrangler waiting on stdin forever.
$botToken      | & npx --yes wrangler@4 secret put BOT_TOKEN      *> $null; if ($LASTEXITCODE -ne 0) { Fail "Setting BOT_TOKEN failed." }
$webhookSecret | & npx --yes wrangler@4 secret put WEBHOOK_SECRET *> $null; if ($LASTEXITCODE -ne 0) { Fail "Setting WEBHOOK_SECRET failed." }
$adminSecret   | & npx --yes wrangler@4 secret put ADMIN_SECRET   *> $null; if ($LASTEXITCODE -ne 0) { Fail "Setting ADMIN_SECRET failed." }

Say "Registering Telegram webhook"
$body = @{
  url = "$workerUrl/webhook"
  secret_token = $webhookSecret
  allowed_updates = '["channel_post","edited_channel_post","message","callback_query"]'
}
try {
  $res = Invoke-RestMethod -Method Post -TimeoutSec 15 -Uri "https://api.telegram.org/bot$botToken/setWebhook" -Body $body
} catch {
  $botToken = $null; $webhookSecret = $null; $adminSecret = $null
  Fail "Telegram webhook failed: $($_.Exception.Message)"
}
$botToken = $null; $webhookSecret = $null; $adminSecret = $null
if (-not $res.ok) { Fail "Telegram webhook failed." }

Say "Done!"
Write-Host "Player: $workerUrl`n"
Write-Host "Next steps:"
Write-Host "1. Add your bot as admin in your music channel."
Write-Host "2. Send /setup to your bot and follow the steps."
Write-Host "3. Send /settings to your bot to open website settings."
