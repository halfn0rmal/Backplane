// Windows Terminal tab launch, without side effects, so it can be unit tested.
// Start writes a PowerShell start script and a .cmd that runs it into the agent's folder. wt gets only the
// .cmd path: tab commands with arguments failed in wt with 0x80070002, the whole command quoted as one
// program name.
// The start script writes its own PID to a file; the hub waits for that file to learn the tab's shell pid.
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
function startScript({ name, folder, token, prompt }) {
  return [
    `$env:BACKPLANE_TAB = ${psQuote(token)}`,
    `$Host.UI.RawUI.WindowTitle = ${psQuote('agent: ' + name)}`,
    `Set-Location -LiteralPath ${psQuote(folder)}`,
    `[IO.File]::WriteAllText(${psQuote(pidPath(folder))}, [string]$PID)`,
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
  const pidFile = pidPath(opts.folder);
  fs.rmSync(pidFile, { force: true }); // a pid left by an earlier start must not be read as this one
  fs.writeFileSync(scriptPath(opts.folder), '\uFEFF' + startScript(opts), 'utf8');
  fs.writeFileSync(cmdPath(opts.folder), CMD_SCRIPT, 'ascii');
}

// Resolves with the pid the tab's script wrote, or rejects after timeoutMs.
async function waitForPid(folder, { timeoutMs = PID_WAIT_MS, intervalMs = 200 } = {}) {
  const file = pidPath(folder);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8').trim(); } catch { /* not written yet */ }
    const pid = Number(text);
    if (/^\d+$/.test(text) && pid > 0) return pid;
    if (Date.now() >= deadline) {
      throw new Error(`the tab did not start: no pid in ${file} within ${timeoutMs / 1000} s. Check the "backplane" Windows Terminal window for an error.`);
    }
    await new Promise(r => setTimeout(r, intervalMs));
  }
}

module.exports = { WT_WINDOW, SCRIPT_FILE, CMD_FILE, PID_FILE, PID_WAIT_MS, psQuote, scriptPath, cmdPath, pidPath, startScript, canTab, tabArgs, writeStartScript, waitForPid };
