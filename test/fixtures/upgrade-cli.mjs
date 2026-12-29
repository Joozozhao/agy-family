// Only the temporary install's CLI may inherit this loopback-only profile.
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
const { spawn } = childProcess;
await import('./isolated-cli.mjs');
const blocked = childProcess.spawn;
childProcess.spawn = (exe, args, options) => {
  const home = process.env.AGY_TEST_PROFILE;
  const env = options?.env || process.env;
  if (exe !== process.execPath || args[0] !== join(home, 'install', 'packages', 'cli', 'bin', 'agy-family.mjs') ||
      !['drain-pending', 'sync'].includes(args[1]) || env.HOME !== home ||
      env.NODE_OPTIONS !== process.env.NODE_OPTIONS) return blocked();
  return spawn(exe, args, options);
};
syncBuiltinESMExports();

// Exercise the real timer callback without waiting three minutes in CI.
if (process.argv.includes('--watch')) {
  const schedule = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => schedule(fn, ms === 180_000 ? 700 : ms, ...args);
}
