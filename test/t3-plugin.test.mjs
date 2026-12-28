import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installAntigravityIntegration, uninstallAntigravityIntegration } from '../packages/cli/src/hook.mjs';
import { manageHostedPlugins, hostedWorkerEnv } from '../packages/cli/src/hosted-plugin.mjs';

const plugin = root => join(root, 'config', 'plugins', 'agy-family-sync');
const hooks = root => join(plugin(root), 'hooks.json');

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'agf-t3-plugin-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  function profile(name, state = 'userdata') {
    const dir = join(home, '.t3', state, 'providers', 'antigravity', name.repeat(64));
    mkdirSync(join(dir, 'antigravity-acp'), { recursive: true });
    return dir;
  }
  return { home, profile };
}

test('T3 plugin refresh updates only managed commands and preserves peer files and user edits', t => {
  const { home, profile } = setup(t);
  const a = profile('a'), b = profile('b', 'dev'), invalid = profile('g');
  mkdirSync(join(a, 'config'), { recursive: true });
  const peer = join(a, 'config', 'hooks.json');
  writeFileSync(peer, '{"other":{"enabled":true}}');
  const opts = { home, platform: 'linux', cliPath: "/path with 'quotes'/agy-family.mjs" };
  assert.equal(installAntigravityIntegration(opts).t3.changed, 2);
  assert.equal(installAntigravityIntegration(opts).t3.changed, 0);
  assert.equal(existsSync(plugin(invalid)), false);
  const original = JSON.parse(readFileSync(hooks(a), 'utf8'));
  original['agy-family-sync'].enabled = false;
  writeFileSync(hooks(a), JSON.stringify(original));
  const extra = join(plugin(b), 'notes.txt');
  writeFileSync(extra, 'user-owned');
  const { t3 } = installAntigravityIntegration({ ...opts, cliPath: '/new/agy-family.mjs' });
  assert.deepEqual(t3, { profiles: 2, installed: 1, changed: 1, skipped: 1 });
  assert.match(readFileSync(hooks(b), 'utf8'), /new\/agy-family\.mjs/);
  assert.equal(uninstallAntigravityIntegration({ home }).t3.changed, 1);
  assert.equal(existsSync(hooks(b)), false);
  assert.equal(readFileSync(extra, 'utf8'), 'user-owned');
  assert.equal(readFileSync(hooks(a), 'utf8'), JSON.stringify(original));
  assert.equal(readFileSync(peer, 'utf8'), '{"other":{"enabled":true}}');
});

test('T3 skips linked configuration directories and unowned plugins without blocking other instances', t => {
  const { home, profile } = setup(t);
  const a = profile('a'), b = profile('b'), c = profile('c'), d = profile('d');
  const outside = join(home, 'other');
  mkdirSync(outside);
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(outside, join(a, 'config'), linkType);
  mkdirSync(join(b, 'config'));
  symlinkSync(outside, join(b, 'config', 'plugins'), linkType);
  mkdirSync(plugin(c), { recursive: true });
  writeFileSync(hooks(c), 'custom');
  const result = manageHostedPlugins({ home, action: 'install', makeCommand: () => 'command' });
  assert.deepEqual(result, { profiles: 4, installed: 1, changed: 1, skipped: 3 });
  assert.ok(existsSync(hooks(d)));
  assert.ok(!existsSync(join(outside, 'plugins')) && !existsSync(join(outside, 'agy-family-sync')));
  assert.equal(manageHostedPlugins({ home, action: 'remove' }).changed, 1);
  assert.equal(readFileSync(hooks(c), 'utf8'), 'custom');
});

test('T3 worker keeps proxy and custom home settings without inheriting isolated ACP credentials', t => {
  const { home, profile } = setup(t);
  const env = {
    GEMINI_HOME: profile('a'), GEMINI_API_KEY: 'fake', GOOGLE_API_KEY: 'fake',
    SSH_CONNECTION: 'real ssh', AGY_ACP_FORCE_FILE_STORAGE: '1', NODE_USE_ENV_PROXY: '1',
  };
  assert.deepEqual(hostedWorkerEnv(env, home), { NODE_USE_ENV_PROXY: '1', SSH_CONNECTION: 'real ssh' });
  assert.equal(hostedWorkerEnv({ ...env, T3CODE_HOME: home }, home).T3CODE_HOME, home);
  assert.equal(hostedWorkerEnv({ GEMINI_HOME: join(home, 'other') }, home).T3CODE_HOME, undefined);
  assert.equal(env.GEMINI_API_KEY, 'fake');
});
