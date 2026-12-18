# Starts the hub (if not running) and every registered agent. With Windows Terminal, each runs as a tab in
# the window named "backplane"; without it, each gets its own window.
# The hub gets its own window too when a HUB_* variable is set: Windows Terminal may not pass this shell's
# environment on to a tab, and the hub would then start with the defaults.
param([string[]]$Only)
$root = Split-Path $PSScriptRoot -Parent
# Same defaults as server/config.js.
$hubHost = if ($env:HUB_HOST) { $env:HUB_HOST } else { '127.0.0.1' }
$hubPort = if ($env:HUB_PORT) { $env:HUB_PORT } else { '4100' }
$hub = if ($env:HUB_URL) { $env:HUB_URL } else { "http://${hubHost}:$hubPort" }

function Test-Hub { try { Invoke-RestMethod "$hub/api/health" -TimeoutSec 2 | Out-Null; $true } catch { $false } }

if (-not (Test-Hub)) {
  # A tab gets a single .cmd without arguments, and not from a path with these characters: see server/tab.js.
  if ((Get-Command wt.exe -ErrorAction SilentlyContinue) -and $root -notmatch '[;%&^(),=]' -and -not (Test-Path Env:HUB_*)) {
    & wt.exe -w backplane new-tab --title Backplane --suppressApplicationTitle -d $root "$root\scripts\hub-tab.cmd"
  } else {
    Write-Output 'The hub starts in a separate window: no Windows Terminal (wt.exe), a folder name it cannot take, or a HUB_* variable is set'
    Start-Process powershell -WorkingDirectory $root -ArgumentList '-NoExit','-Command',"`$Host.UI.RawUI.WindowTitle='Backplane'; node server/index.js"
  }
  for ($i = 0; $i -lt 20 -and -not (Test-Hub); $i++) { Start-Sleep -Milliseconds 500 }
  if (-not (Test-Hub)) { throw "hub did not start" }
}

$agents = Invoke-RestMethod "$hub/api/agents"
foreach ($a in $agents) {
  if ($Only -and $Only -notcontains $a.name) { continue }
  $r = Invoke-RestMethod -Method Post "$hub/api/agents/$($a.name)/start"
  Write-Output "$($a.name): pid $($r.pid) $($r.note)"
}
Start-Process $hub
