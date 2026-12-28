// Explicit, local-only registrations for clients that launch agy acp with
// --gemini-dir or --app-data-dir. Never discover profiles by walking projects.
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, parse, resolve } from 'node:path';

export function acpProfilesPath(home = homedir()) {
  return join(home, '.config', 'agy-family', 'acp-profiles.json');
}

export function absoluteProfilePath(value, home, relativeTo = '') {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f]/.test(value)) throw new Error('Invalid ACP path');
  const path = value.replace(/^~(?=$|[\\/])/, () => home);
  if (!relativeTo && !isAbsolute(path)) throw new Error('Use an absolute path for --gemini-dir.');
  const dir = resolve(relativeTo || home, path);
  if (dir === parse(dir).root) throw new Error('A filesystem root is not an ACP profile.');
  return dir;
}

export function readAcpProfiles(home = homedir(), onError) {
  try {
    const data = JSON.parse(readFileSync(acpProfilesPath(home), 'utf8'));
    if (data?.version !== 1 || !Array.isArray(data.profiles)) throw new Error('Unsupported ACP profiles file');
    return data.profiles.map(p => {
      const dir = absoluteProfilePath(p.dir, home);
      return { dir, dataDir: p.dataDir ? absoluteProfilePath(p.dataDir, home) : '', noHook: p.noHook === true };
    });
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    if (!onError) throw new Error('Cannot read acp-profiles.json. Check the local profile configuration.');
    onError(err);
    return [];
  }
}

export function acpDataDirs({ dir, dataDir }) {
  return dataDir ? [dataDir] : [join(dir, 'antigravity-cli'), join(dir, 'antigravity-acp')];
}

export function physicalPath(dir) {
  try { return realpathSync.native(dir); } catch { return resolve(dir); }
}
