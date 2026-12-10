# Telegram Music Player — one-command installer (PowerShell).
# Asks for your bot token + Telegram ID, then creates the D1 database,
# sets secrets, deploys the Worker and registers the Telegram webhook.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

function Say($m) { Write-Host "`n==> $m" }
function Fail($m) { Write-Host "`nError: $m" -ForegroundColor Red; exit 1 }

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail "Node.js is required. Install it from https://nodejs.org and run this again." }
if (-not (Get-Command npx -ErrorAction SilentlyContinue)) { Fail "npx is required (it comes with Node.js)." }
if (-not (Test-Path schema.sql) -or -not (Test-Path wrangler.toml.example)) { Fail "Run this from the telegram-music-player folder." }

function Wrangler { & npx --yes wrangler@4 @args }

Say "Telegram Music Player installer"
Write-Host "You need: a bot from @BotFather and a free Cloudflare account.`n"

$secure = Read-Host "Bot token (from @BotFather, hidden)" -AsSecureString
$botToken = [Runtime.InteropServices.Marshal]::PtrToStringAuto(
  [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
if (-not $botToken) { Fail "Bot token is empty." }

$ownerId = Read-Host "Your numeric Telegram user ID"
if ($ownerId -notmatch '^\d+$') { Fail "Owner ID must be numbers only." }

$workerName = Read-Host "Worker name [telegram-music-player]"
if (-not $workerName) { $workerName = 'telegram-music-player' }
if ($workerName -notmatch '^[a-z0-9-]+$') { Fail "Worker name: lowercase letters, numbers and dashes only." }

function New-Secret {
  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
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
  $list = Wrangler d1 list --json 2>$null | ConvertFrom-Json
  $db = $list | Where-Object { $_.name -eq $workerName } | Select-Object -First 1
  if ($db) { $dbId = if ($db.uuid) { $db.uuid } else { $db.id } }
}
if (-not $dbId) { Fail "Could not create or find the D1 database. Output: $createOut" }
Write-Host "Database ID: $dbId"

Say "Applying schema"
Wrangler d1 execute $workerName --remote --file schema.sql *> $null
if ($LASTEXITCODE -ne 0) { Fail "Applying schema.sql failed." }

Say "Writing wrangler.toml"
(Get-Content wrangler.toml.example) `
  -replace '^name = .*', "name = `"$workerName`"" `
  -replace '^database_name = .*', "database_name = `"$workerName`"" `
  -replace '^database_id = .*', "database_id = `"$dbId`"" `
  -replace '^OWNER_ID = .*', "OWNER_ID = `"$ownerId`"" |
  Set-Content wrangler.toml

Say "Setting secrets"
$botToken      | Wrangler secret put BOT_TOKEN      *> $null; if ($LASTEXITCODE -ne 0) { Fail "Setting BOT_TOKEN failed." }
$webhookSecret | Wrangler secret put WEBHOOK_SECRET *> $null; if ($LASTEXITCODE -ne 0) { Fail "Setting WEBHOOK_SECRET failed." }
$adminSecret   | Wrangler secret put ADMIN_SECRET   *> $null; if ($LASTEXITCODE -ne 0) { Fail "Setting ADMIN_SECRET failed." }

Say "Deploying"
$deployOut = (Wrangler deploy 2>&1 | Out-String)
if ($LASTEXITCODE -ne 0) { Write-Host $deployOut; Fail "Deploy failed." }
$workerUrl = ([regex]::Match($deployOut, 'https://[a-z0-9.-]+\.workers\.dev')).Value
if (-not $workerUrl) { Write-Host $deployOut; Fail "Could not find the worker URL in deploy output." }

Say "Registering Telegram webhook"
$body = @{
  url = "$workerUrl/webhook"
  secret_token = $webhookSecret
  allowed_updates = '["channel_post","edited_channel_post","message","callback_query"]'
}
try {
  $res = Invoke-RestMethod -Method Post -Uri "https://api.telegram.org/bot$botToken/setWebhook" -Body $body
} catch { Fail "Telegram webhook failed: $_" }
$botToken = $null; $webhookSecret = $null; $adminSecret = $null
if (-not $res.ok) { Fail "Telegram webhook failed." }

Say "Done!"
Write-Host "Player: $workerUrl`n"
Write-Host "Next steps:"
Write-Host "1. Add your bot as admin in your music channel."
Write-Host "2. Send /setup to your bot and follow the steps."
Write-Host "3. Send /settings to your bot to open website settings."
