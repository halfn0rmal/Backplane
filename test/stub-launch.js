// Preloaded into a test hub (node -r) so that starting or stopping an agent never opens or kills a window
// or tab, and never calls wt.exe.
// Records each call in STUB_LAUNCH_LOG, one JSON line per call. A wt.exe call is logged with the start
// script it would run appended, and the stub writes the pid file that script would write.
// STUB_LAUNCH_FAIL names an agent that fails to start.
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const tab = require('../server/tab');

const real = childProcess.execFileSync;
childProcess.execFileSync = (file, args, options) => {
  if (!['powershell', 'taskkill', 'wt.exe'].includes(file)) return real(file, args, options);
  let command = args.join(' ');
  const script = file === 'wt.exe' ? tab.scriptPath(path.dirname(args[args.length - 1])) : null;
  if (script) command += '\n' + fs.readFileSync(script, 'utf8');
  fs.appendFileSync(process.env.STUB_LAUNCH_LOG, JSON.stringify({ file, args, command }) + '\n');
  const fail = process.env.STUB_LAUNCH_FAIL;
  if (fail && command.includes(`agent: ${fail}'`)) throw new Error('stub launch failure');
  if (script) {
    fs.writeFileSync(tab.pidPath(path.dirname(script)), String(process.pid)); // a live pid
    return '';
  }
  return `${process.pid}\n`; // a live pid, so the hub treats the agent as running
};
