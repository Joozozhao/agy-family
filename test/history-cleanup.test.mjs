import test from 'node:test';
import assert from 'node:assert/strict';
import { issueBoard, hour } from './fixtures/issue-board.mjs';

async function history(t, removed, { age = 24, first = {} } = {}) {
  const board = issueBoard(t);
  const { configure, add, sync, now, advance, notifications } = board;
  await configure({ webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test', webhookFormat: 'feishu' });
  const member = await add('Alice');
  const hourMs = (Math.floor(now() / hour) - age) * hour;
  const payload = counts => {
    const steps = counts.reduce((sum, n) => sum + n, 0);
    return {
      odometer: { dbFiles: counts.length, allTimeSteps: steps, allTimeTokens: steps * 10000 },
      sessionWatermarks: counts.map((n, i) => ({
        id: String(i).padStart(12, '0'), steps: n, tokens: n * 10000, lastTsMs: hourMs + 1000,
      })),
      buckets: [{ source: 'cli', model: 'Gemini 4 Neon', steps, inputTokens: steps * 10000, hourMs }],
    };
  };
  const result = await sync(member, { ...payload([5, ...removed]), ...first });
  assert.equal(result.acceptedBuckets, 1);
  notifications.length = 0;
  advance(300_000);
  return { ...board, clean: overrides => sync(member, { ...payload([5]), ...overrides }), payload };
}

test('#70: removing one fully reported 25-step conversation preserves the original total without a risk flag or webhook', async t => {
  const { clean, api, notifications, now } = await history(t, [25]);
  const res = await clean();
  assert.equal(res.integrityBlocked, 1);
  assert.equal(res.usageThroughAt, now());
  const board = await api('board?period=7d');
  assert.equal(board.members[0].steps, 30);
  assert.equal(board.members[0].integrityFlags7d, 0);
  const events = (await api('admin/overview')).integrityEvents;
  assert.deepEqual(events.map(e => [e.kind, e.severity]), [['odometer.shrink', 'info']]);
  assert.equal(notifications.length, 0);
});

test('#70: two complete historical sessions can disappear while other files replace them', async t => {
  const { clean, api, payload, notifications } = await history(t, [8, 8]);
  const next = payload([5, 2, 2]);
  next.sessionWatermarks[1].id = '000000000011';
  next.sessionWatermarks[2].id = '000000000012';
  await clean(next);
  assert.deepEqual((await api('admin/overview')).integrityEvents.map(e => [e.kind, e.severity]), [['session.wipe', 'info']]);
  assert.equal(notifications.length, 0);
});

test('#70: replaying the exact cleaned hour stays informational, but further shrinkage still alerts', async t => {
  const { clean, api, notifications, advance, payload } = await history(t, [150]);
  await clean();
  advance(2 * hour);
  await clean();
  const events = async () => (await api('admin/overview')).integrityEvents;
  assert.deepEqual((await events()).map(e => e.severity), ['info']);
  assert.equal(notifications.length, 0);
  advance(60_000);
  await clean(payload([3]));
  assert.ok((await events()).some(e => e.kind === 'bucket.rollback' && e.severity === 'high'));
  assert.ok(notifications.length > 0);
});

test('#70: a cleanup note does not mute a subsequent in-place shrink or partial upload', async t => {
  const { clean, api, payload, notifications, advance } = await history(t, [60, 8]);
  const next = payload([5, 4, 18]);
  next.sessionWatermarks[1].id = '000000000011';
  next.sessionWatermarks[2].id = '000000000012';
  await clean(next);
  assert.deepEqual((await api('admin/overview')).integrityEvents.map(e => e.severity), ['info']);
  advance(60_000);
  next.sessionWatermarks[2].steps = 2;
  await clean({ ...next, incompleteSync: true, usageThroughAt: undefined });
  const events = (await api('admin/overview')).integrityEvents;
  assert.ok(events.some(e => e.kind === 'session.wipe' && e.severity === 'high'));
  assert.ok(notifications.length > 0);
});

test('#70: a live hour, absent prior coverage or incomplete scan keeps the alert and the retained usage', async t => {
  for (const scenario of ['current', 'prior-gap', 'partial', 'missing-coverage']) {
    const { clean, api, notifications } = await history(t, [25], {
      age: scenario === 'current' ? 0 : 24,
      first: scenario === 'prior-gap' ? { usageThroughAt: undefined } : {},
    });
    const result = await clean(scenario === 'partial' ? { incompleteSync: true } :
      scenario === 'missing-coverage' ? { usageThroughAt: undefined } : {});
    if (scenario === 'current') assert.equal(result.usageThroughAt, null);
    const events = (await api('admin/overview')).integrityEvents;
    assert.ok(events.some(e => e.kind === 'odometer.shrink' && e.severity === 'high'), scenario);
    assert.ok(events.some(e => e.kind === 'bucket.rollback' && e.severity === 'high'), scenario);
    assert.ok(notifications.length > 0, scenario);
    assert.equal((await api('board?period=7d')).members[0].steps, 30);
  }
});

test('#70: expired session lists still respect previously retained hours and do not excuse a missing history', async t => {
  for (const steps of [75, 70, 5]) {
    const stored = steps === 75;
    const { api, clean, notifications } = await history(t, [70], {
      first: { sessionWatermarks: [], ...(stored ? {} : { buckets: [
        { source: 'cli', model: 'Gemini 4 Neon', steps, inputTokens: steps * 10000, hourMs: Date.UTC(2026, 11, 27, 12) },
      ] }) },
    });
    await clean({ buckets: [], sessionWatermarks: [] });
    const events = (await api('admin/overview')).integrityEvents;
    assert.equal(events.find(e => e.kind === 'odometer.shrink')?.severity, stored ? 'info' : 'high');
    assert.equal(notifications.length, stored ? 0 : 1);
  }
});
