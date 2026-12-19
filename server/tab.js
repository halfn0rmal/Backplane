// Windows Terminal tab launch, without side effects, so it can be unit tested.
// Start writes a PowerShell start script and a .cmd that runs it into the agent's folder. wt gets only the
// .cmd path: tab commands with arguments failed in wt with 0x80070002, the whole command quoted as one
// program name.
//
// The pid file decides whether a tab may run claude, so that no session runs without the hub knowing its pid:
// - Start creates it empty. The start script opens it exclusively and writes its own PID into it.
// - A start that is cancelled or times out renames the file away (cancelStart). The rename and the script's
//   write can't overlap: either the hub gets the pid, or the script finds no file and exits.
// - A script that finds a pid already in the file exits too, e.g. a tab that Windows Terminal restored.
const fs = require('fs');
const path = require('path');

// Windows Terminal window that holds the agents' tabs (and the hub's, from start-team).
const WT_WINDOW = 'backplane';
const SCRIPT_FILE = '.backplane-start.ps1';
const CMD_FILE = '.backplane-start.cmd';
const PID_FILE = '.backplane-tab.pid';
const PID_WAIT_MS = 15000;

const psQuote = s => `'${String(s).replace(/'/g, "''")}'`;

const scriptPath = folder => path.join(folder, SCRIPT_FILE);
const cmdPath = folder => path.join(folder, CMD_FILE);
const pidPath = folder => path.join(folder, PID_FILE);

// PowerShell run in the tab. Every value is single-quoted, so spaces, quotes and $ in paths are literal.
function startScript({ name, folder, prompt }) {
  return [
    `$Host.UI.RawUI.WindowTitle = ${psQuote('agent: ' + name)}`,
    `Set-Location -LiteralPath ${psQuote(folder)}`,
    `$pidFile = ${psQuote(pidPath(folder))}`,
    '$f = $null',
    'while (-not $f) {',
    "  try { $f = [IO.File]::Open($pidFile, 'Open', 'ReadWrite', 'None') }",
    '  catch {',
    '    if (-not [IO.File]::Exists($pidFile)) { [Environment]::Exit(0) }',
    '    Start-Sleep -Milliseconds 50', // the hub is reading it
    '  }',
    '}',
    'if ($f.Length) { [Environment]::Exit(0) }',
    '$b = [Text.Encoding]::ASCII.GetBytes([string]$PID)',
    '$f.Write($b, 0, $b.Length)',
    '$f.Close()',
    `claude ${psQuote(prompt)}`,
    '',
  ].join('\r\n');
}

// %~dp0 is the .cmd's own folder, so no path is written into the file. Stop kills PowerShell; cmd then ends
// with 0, so that Windows Terminal closes the tab. 'exit 0' is on the same line so that cmd does not have
// to read the file again.
const CMD_SCRIPT = `@echo off\r\npowershell -NoExit -ExecutionPolicy Bypass -File "%~dp0${SCRIPT_FILE}" & exit 0\r\n`;

// False for a folder whose .cmd may not start from a tab: wt splits its command line at ';', and cmd
// expands %VAR% and, when the path is not quoted, breaks it at the other characters.
const canTab = folder => !/[;%&^(),=]/.test(folder);

function tabArgs({ name, folder }) {
  return ['-w', WT_WINDOW, 'new-tab', '--title', name, '--suppressApplicationTitle', '-d', folder,
    cmdPath(folder)];
}

// UTF-8 with BOM: Windows PowerShell 5.1 reads a BOM-less script as the ANSI code page.
function writeStartScript(opts) {
  fs.writeFileSync(scriptPath(opts.folder), '\uFEFF' + startScript(opts), 'utf8');
  fs.writeFileSync(cmdPath(opts.folder), CMD_SCRIPT, 'ascii');
  fs.writeFileSync(pidPath(opts.folder), ''); // also clears the pid of an earlier start
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function readPid(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8').trim(); } catch { /* missing, or the script has it open */ }
  return /^\d+$/.test(text) ? Number(text) : 0;
}

// Withdraws a start. Resolves with the pid if the tab's script got there first, otherwise 0: then the
// script will not run claude.
async function cancelStart(folder) {
  const taken = `${pidPath(folder)}.cancelled`;
  for (let tries = 0; ; tries++) {
    try { fs.renameSync(pidPath(folder), taken); break; } catch (e) {
      if (e.code === 'ENOENT') return 0;
      if (tries >= 100) throw e;
      await sleep(20); // the script has it open
    }
  }
  const pid = readPid(taken);
  fs.rmSync(taken, { force: true });
  return pid;
}

// Resolves with the pid the tab's script wrote. Rejects after timeoutMs, or when signal is aborted; the
// tab then won't run claude.
async function waitForPid(folder, { timeoutMs = PID_WAIT_MS, intervalMs = 200, signal } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let pid = readPid(pidPath(folder));
    if (pid) return pid;
    const cancelled = signal && signal.aborted;
    if (cancelled || Date.now() >= deadline) {
      pid = await cancelStart(folder);
      if (pid) return pid;
      throw new Error(cancelled ? 'start cancelled: the agent was stopped or removed'
        : `the tab did not start within ${timeoutMs / 1000} s. Check the "${WT_WINDOW}" Windows Terminal window for an error.`);
    }
    await sleep(intervalMs);
  }
}

module.exports = { WT_WINDOW, SCRIPT_FILE, CMD_FILE, PID_FILE, PID_WAIT_MS, psQuote, scriptPath, cmdPath, pidPath, startScript, canTab, tabArgs, writeStartScript, cancelStart, waitForPid };
