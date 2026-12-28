// Some ACP providers start agy with a private --gemini-dir. A native Stop-only
// plugin leaves the profile's hooks.json, skills, MCP and sign-in settings intact.
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { writeJsonAtomic } from '../../core/src/fs-json.mjs';
import { physicalPath, readAcpProfiles } from '../../core/src/acp-profiles.mjs';
import { t3Profiles } from '../../core/src/scanner.mjs';

const NAME = 'agy-family-sync';
const MANIFEST = {
  $schema: 'https://antigravity.google/schemas/v1/plugin.json',
  name: NAME,
  version: '1.0.0',
  description: 'Sync agy-family usage after Antigravity turns.',
};
const MARKER = '.agy-family-managed.json';

// T3 may pass its data root via --base-dir rather than T3CODE_HOME. Use only
// its exact profile layout and never cache the ACP email as a native login.
export function hostedWorkerEnv(env, home = homedir()) {
  const next = { ...env };
  const profile = env.GEMINI_HOME || '';
  if (isAbsolute(profile) && /[\\/](?:userdata|dev)[\\/]providers[\\/]antigravity[\\/][a-f0-9]{64}[\\/]?$/.test(profile)) {
    const base = resolve(profile, '../../../..');
    if (!env.T3CODE_HOME && base !== join(home, '.t3')) next.T3CODE_HOME = base;
  } else if (isAbsolute(profile) && resolve(profile) !== join(home, '.gemini')) {
    // Keep storage hints for the scanner without redirecting a native
    // quota probe into the hosted agent's login.
    next.AGY_FAMILY_ACP_HOME = profile;
  }
  if (env.ANTIGRAVITY_HOME) next.AGY_FAMILY_ACP_DATA = env.ANTIGRAVITY_HOME;
  for (const key of ['GEMINI_HOME', 'ANTIGRAVITY_HOME', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE', 'AGY_ACP_FORCE_FILE_STORAGE']) {
    delete next[key];
  }
  if (next.SSH_CONNECTION === '127.0.0.1 0 127.0.0.1 0') delete next.SSH_CONNECTION;
  return next;
}

function pluginState({ base, dir }) {
  const target = join(dir, 'config', 'plugins', NAME);
  // Never write through a linked config, plugin directory, Windows junction
  // or file. Unlike conversation discovery this operation owns files on disk.
  if (!isAbsolute(base) || !lstatSync(dir).isDirectory()) throw new Error('Missing ACP profile');
  let exists = false;
  const stopAt = resolve(base);
  for (let path = target; ; path = dirname(path)) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error('Not a private profile directory');
    if (path === target) exists = Boolean(stat);
    if (path === stopAt || path === dirname(path)) break;
  }
  if (!exists) return { target, installed: false };

  // A matching directory name does not imply ownership. Preserve user edits
  // (including a disabled Stop entry) even on upgrade or uninstall.
  for (const file of [MARKER, 'plugin.json', 'hooks.json']) {
    if (!lstatSync(join(target, file)).isFile()) throw new Error('Unmanaged ACP plugin');
  }
  if (JSON.parse(readFileSync(join(target, MARKER), 'utf8')).digest !== digest(target)) {
    throw new Error('Modified ACP plugin');
  }
  return { target, installed: true };
}

function writePlugin(target, hooks, installed) {
  // Publish a new plugin as a unit. A failed install must not strand an
  // unmarked directory that future installs would treat as user-owned.
  const parent = dirname(target);
  if (!installed) mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = installed ? target : mkdtempSync(join(parent, '.' + NAME + '-'));
  try {
    writeJsonAtomic(join(dir, 'hooks.json'), hooks);
    if (!installed) writeJsonAtomic(join(dir, 'plugin.json'), MANIFEST);
    writeJsonAtomic(join(dir, MARKER), { digest: digest(dir) });
    if (!installed) renameSync(dir, target);
  } catch (err) {
    if (!installed) rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

function digest(target) {
  return createHash('sha256')
    .update(readFileSync(join(target, 'plugin.json')))
    .update(readFileSync(join(target, 'hooks.json')))
    .digest('hex');
}

// install refreshes the launcher path on upgrades. discover only fills in
// profiles created since installation. inspect is strictly read-only.
export function manageHostedPlugins({
  home = homedir(), env = home === homedir() ? process.env : {}, action = 'inspect', makeCommand,
  kind = 't3code', profiles: selected,
} = {}) {
  const result = { profiles: 0, installed: 0, changed: 0, skipped: 0 };
  const onError = () => result.skipped++;
  const profiles = kind === 't3code'
    ? t3Profiles(home, { env, onDiscoveryError: onError })
    : (selected || readAcpProfiles(home, onError)).filter(p => !p.noHook).map(p => ({ base: p.dir, dir: p.dir }));
  let command;
  for (const profile of profiles) {
    result.profiles++;
    try {
      // The default home already has the native Stop hook.
      if (kind === 'acp' && physicalPath(profile.dir) === physicalPath(join(home, '.gemini'))) {
        result.profiles--;
        continue;
      }
      const { target, installed } = pluginState(profile);
      if (action === 'remove') {
        if (installed) {
          for (const file of ['plugin.json', 'hooks.json', MARKER]) unlinkSync(join(target, file));
          try { rmdirSync(target); } catch { /* Leave any other files untouched. */ }
          result.changed++;
        }
        continue;
      }
      if (action === 'install' || (action === 'discover' && !installed)) {
        command ??= makeCommand();
        const hooks = { [NAME]: { Stop: [{ type: 'command', command, timeout: 5 }] } };
        if (!installed || JSON.parse(readFileSync(join(target, 'hooks.json'), 'utf8'))[NAME]?.Stop?.[0]?.command !== command) {
          writePlugin(target, hooks, installed);
          result.changed++;
        }
        result.installed++;
      } else if (installed) {
        result.installed++;
      }
    } catch {
      // A broken or read-only profile must never break native auto-sync.
      result.skipped++;
    }
  }
  return result;
}
