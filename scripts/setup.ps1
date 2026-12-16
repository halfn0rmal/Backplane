# Run with: powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
# One-time setup: deps, git repo with initial commit, initial team.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
Set-Location $root
npm install
if (-not (Test-Path .git)) {
  git init -b main
  git add -A
  git commit -m "Initial Backplane"
}
node scripts/seed.js
