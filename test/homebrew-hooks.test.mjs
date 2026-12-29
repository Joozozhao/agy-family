import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { buildStatusLineTapCommand, installStatusLineTap } from '../packages/core/src/index.mjs';
import { buildHookCommand, FAMILY_HOOK_NAME, installAntigravityIntegration } from '../packages/cli/src/hook.mjs';

function brewFixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'agy-brew-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const prefix = join(home, 'Homebrew Test');
  const install = (formula, version) => {
    const node = join(prefix, 'Cellar', formula, version, 'bin', 'node');
    mkdirSync(dirname(node), { recursive: true });
    writeFileSync(node, '#!/bin/sh\necho ' + version + ' "$3"\n', { mode: 0o755 });
    return node;
  };
  const link = (node, ...parts) => {
    const alias = join(prefix, ...parts, 'bin', 'node');
    mkdirSync(dirname(alias), { recursive: true });
    rmSync(alias, { force: true });
    symlinkSync(node, alias);
    return alias;
  };
  const cliPath = join(home, 'agy-family.mjs');
  return { home, install, link, cliPath };
}

test('#71: persisted macOS hooks and statusLine still execute after a Homebrew Node upgrade',
  { skip: process.platform === 'win32' }, t => {
    const { home, install, link, cliPath } = brewFixture(t);
    const executable = install('node', '26.15.1_3');
    const stable = link(executable);
    const options = { home, executable, cliPath, platform: 'darwin' };
    const { hooksFile } = installAntigravityIntegration(options);
    const { settingsFile } = installStatusLineTap(options);
    const hooks = JSON.parse(readFileSync(hooksFile, 'utf8'))[FAMILY_HOOK_NAME];
    const tap = JSON.parse(readFileSync(settingsFile, 'utf8')).statusLine.command;
    const commands = [hooks.PreInvocation[0].command, hooks.Stop[0].command, tap];
    for (const cmd of commands) assert.ok(cmd.includes(stable), cmd);
    link(install('node', '26.16.0'));
    rmSync(executable);
    assert.deepEqual(commands.map(cmd => execSync(cmd, { encoding: 'utf8' }).trim()),
      ['26.16.0 pre-invocation', '26.16.0 stop', '26.16.0 statusline']);
  });

test('#71: a versioned Homebrew formula must not switch Node majors or use a stale link',
  { skip: process.platform === 'win32' }, t => {
    const { install, link, cliPath } = brewFixture(t);
    const executable = install('node@22', '22.15.0');
    const unrelated = install('node', '26.15.1');
    link(unrelated);
    const hook = (platform = 'darwin') => buildHookCommand(executable, cliPath, 't3-stop', platform);
    const status = () => buildStatusLineTapCommand(executable, cliPath, 'darwin');
    for (const cmd of [hook(), status()]) assert.ok(cmd.includes(executable), cmd);
    const pinned = link(executable, 'opt', 'node@22');
    for (const cmd of [hook(), status()]) assert.ok(cmd.includes(pinned), cmd);
    assert.ok(hook('linux').includes(executable));
    link(unrelated, 'opt', 'node@22');
    for (const cmd of [hook(), status()]) assert.ok(cmd.includes(executable), cmd);
  });
