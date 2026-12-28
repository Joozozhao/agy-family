// Never run npm or the user's hooks when testing the upgrade path.
import './isolated-cli.mjs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

childProcess.spawnSync = (file, args) => {
  if (args.includes('install') && args.includes('agy-family@latest')) return { status: 0 };
  if (args.includes('root') || args.includes('--version')) return { status: 0, stdout: '' };
  if (args.slice(-2).join(' ') === 'hook on') {
    console.log('fixture: hook on');
    return { status: 0 };
  }
  throw new Error('Unexpected update subprocess: ' + file);
};
syncBuiltinESMExports();
