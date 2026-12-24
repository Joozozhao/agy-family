#!/usr/bin/env node
// Fast-path entrypoint for agy-family CLI & hooks (#53).
// Routes `hook-run statusline` straight to the lightweight runner without loading the full CLI graph.

const entryUrl = new URL('./agy-family.mjs', import.meta.url);
if (process.argv[2] === 'hook-run' && process.argv[3] === 'statusline') {
  const { runStatusLineHook } = await import('../src/statusline-hook.mjs');
  await runStatusLineHook(entryUrl);
} else {
  const { runCliMain } = await import('../src/cli-main.mjs');
  await runCliMain(entryUrl);
}
