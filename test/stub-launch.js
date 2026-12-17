// Preloaded into a test hub (node -r) so that starting or stopping an agent never opens or kills a window.
// Records each call in STUB_LAUNCH_LOG, one JSON line per call. STUB_LAUNCH_FAIL names an agent that fails to start.
const fs = require('fs');
const childProcess = require('child_process');

const real = childProcess.execFileSync;
childProcess.execFileSync = (file, args, options) => {
  if (file !== 'powershell' && file !== 'taskkill') return real(file, args, options);
  const command = args.join(' ');
  fs.appendFileSync(process.env.STUB_LAUNCH_LOG, JSON.stringify({ file, command }) + '\n');
  const fail = process.env.STUB_LAUNCH_FAIL;
  if (fail && command.includes(`agent: ${fail}'`)) throw new Error('stub launch failure');
  return `${process.pid}\n`; // a live pid, so the hub treats the agent as running
};
