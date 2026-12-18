// Windows Terminal tab launch, without side effects, so it can be unit tested.
// Start writes a start script into the agent's folder and has wt run it with -File. The tab command
// stays short: a long inline command (-EncodedCommand) failed in wt with 0x80070002, see tabArgs.
// The script writes its own PID to a file; the hub waits for that file to learn the tab's shell pid.
const fs = require('fs');
const path = require('path');

// Windows Terminal window that holds the agents' tabs (and the hub's, from start-team).
const WT_WINDOW = 'backplane';
const SCRIPT_FILE = '.backplane-start.ps1';
const PID_FILE = '.backplane-tab.pid';
const PID_WAIT_MS = 15000;

const psQuote = s => `'${String(s).replace(/'/g, "''")}'`;

const scriptPath = folder => path.join(folder, SCRIPT_FILE);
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

// wt splits its command line into subcommands at ';' (escaped as '\;'), so a path holding ';' would
// be cut. Refused rather than escaped: the escaping is untested against a real wt.
function tabArgs({ name, folder }) {
  if (folder.includes(';')) throw new Error(`agent folder contains ';', which Windows Terminal treats as a command separator: ${folder}`);
  return ['-w', WT_WINDOW, 'new-tab', '--title', name, '--suppressApplicationTitle', '-d', folder,
    'powershell', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', scriptPath(folder)];
}

// UTF-8 with BOM: Windows PowerShell 5.1 reads a BOM-less script as the ANSI code page.
function writeStartScript(opts) {
  const pidFile = pidPath(opts.folder);
  fs.rmSync(pidFile, { force: true }); // a pid left by an earlier start must not be read as this one
  fs.writeFileSync(scriptPath(opts.folder), '\uFEFF' + startScript(opts), 'utf8');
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

module.exports = { WT_WINDOW, SCRIPT_FILE, PID_FILE, PID_WAIT_MS, psQuote, scriptPath, pidPath, startScript, tabArgs, writeStartScript, waitForPid };
