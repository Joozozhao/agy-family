import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { renderDashboardJs } from '../packages/server-core/src/ui.mjs';

test('#76: notices with only pending devices can be dismissed until the cycle or reason changes', () => {
  const src = renderDashboardJs().match(/^function renderCoverageBanner\([\s\S]*?^\}/m)[0];
  for (const lang of ['zh', 'en']) {
    const storage = new Map();
    const banner = { querySelector: () => null, append(button) { this.button = button; } };
    const render = runInNewContext(src + '\nrenderCoverageBanner', {
      lang, fmtBoardTime: String, esc: String,
      document: { getElementById: () => banner, createElement: () => ({}) },
      localStorage: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) },
    });
    const pending = [{ pool: 'gemini-weekly', reason: 'coverage', resetAt: 100, uncoveredMemberIds: ['id'] }];
    render([], pending, pending);
    assert.match(banner.innerHTML, /<summary>/);
    assert.equal(banner.button.type, 'button');
    assert.match(banner.button.ariaLabel, lang === 'zh' ? /关闭/ : /Dismiss/);
    banner.button.onclick();
    render([], pending, pending);
    assert.equal(banner.className, 'callout');
    pending[0].resetAt = 200;
    render([], pending, pending);
    assert.match(banner.className, /\bshow\b/);
    banner.button.onclick();
    render(['pending'], [], [{ ...pending[0], reason: 'no-matching-usage' }]);
    assert.match(banner.className, /\bshow\b/);
    banner.button.onclick();
    assert.equal(banner.className, 'callout');
  }
});
