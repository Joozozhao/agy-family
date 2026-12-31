import assert from 'node:assert/strict';
import { createApp } from '../../packages/server-core/src/index.mjs';
import { createSqliteAdapter } from '../../packages/server-node/src/db-sqlite.mjs';

export const hour = 3_600_000;
export const day = 24 * hour;

export function issueBoard(t) {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  let clock = Date.UTC(2026, 11, 28, 12, 15);
  const notifications = [];
  const app = createApp({
    db, adminKey: 'fixture', nowFn: () => clock, publicBaseUrl: 'https://board.test',
    fetchFn: async (_url, init) => {
      notifications.push(JSON.parse(init.body));
      return Response.json({ code: 0 });
    },
  });
  async function api(path, { method = 'GET', body, token, status, raw = false } = {}) {
    const headers = token ? { Authorization: 'Bearer ' + token } : { 'X-Admin-Key': 'fixture' };
    const result = await app(new Request('https://board.test/api/' + path, {
      method, headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }));
    if (raw) return result;
    const value = await result.json();
    assert.ok(status ? result.status === status : result.ok, path + ' ' + result.status + ' ' + value.error);
    return value;
  }
  return {
    api, db, notifications, now: () => clock, advance: ms => clock += ms,
    add: (name, fields) => api('admin/members', { method: 'POST', body: { name, usageSince: null, ...fields } }),
    configure: body => api('admin/settings', { method: 'PATCH', body }),
    sync: (member, body = {}) => api('sync', { method: 'POST', token: member.token, body: {
      deviceId: 'device-first', client: { kind: 'cli', version: '0.7.28' },
      syncedAt: clock, usageThroughAt: clock, lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 1, allTimeTokens: 1000 }, buckets: [], ...body,
    } }),
  };
}
