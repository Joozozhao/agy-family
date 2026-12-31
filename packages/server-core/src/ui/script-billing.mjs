// Current estimates share the board refresh. Closed periods are fetched only on demand.
export const SCRIPT_BILLING = `
function billingDate(ms, offset, time = false) {
  const iso = new Date(ms + offset * 60000).toISOString();
  return iso.slice(0, 10) + (time ? ' ' + iso.slice(11, 16) : '');
}

function billingRange(b) {
  const start = billingDate(b.startMs, b.timezoneOffsetMin);
  const end = billingDate(b.endMs, b.timezoneOffsetMin);
  return start + ' – ' + end + (lang === 'zh' ? '（不含）' : ' (exclusive)');
}

function billingMoney(b, amount = b.totalMinor) {
  return fmtMoney(amount / 10 ** b.minorDigits, b.currency);
}

function billingBreakdown(b, admin = false) {
  const zh = lang === 'zh';
  const cards = b.members.map(m => {
    const name = m.name || (zh ? '已停用成员' : 'Inactive member');
    const pct = m.weightUsd > 0 && m.sharePct < 0.01 ? '<0.01%' : m.sharePct.toFixed(2) + '%';
    const pending = !m.devices || m.pendingDevices > 0;
    const coverage = !m.devices ? (zh ? '暂无设备记录' : 'No device records')
      : pending ? (zh ? m.pendingDevices + ' 台待同步' : m.pendingDevices + ' pending')
      : (zh ? '已上报' : 'Reported');
    const through = admin && m.throughAt ? (zh ? ' · 用量截至 ' : ' · Through ') + billingDate(m.throughAt, b.timezoneOffsetMin, true) : '';
    const weight = admin ? '<div class="billing-detail">' + esc((zh ? '参考用量 ' : 'Reference ') +
      '$' + Number(m.weightUsd.toPrecision(6)) + (m.inactive ? (zh ? ' · 已停用' : ' · Inactive') : '')) + '</div>' : '';
    return '<li><div class="billing-row"><strong>' + esc(name) + '</strong><b class="mono">' +
      esc(b.hasUsage ? billingMoney(b, m.amountMinor) : '—') + '</b></div>' +
      '<div class="billing-row"><span class="mono">' + esc(pct) + '</span>' +
      '<span class="' + (pending ? 'billing-pending' : '') + '">' + esc(coverage + through) + '</span></div>' + weight + '</li>';
  }).join('');
  const notes = [
    zh ? '全部来源按模型参考价计算，与当前筛选和周池重置无关。' : 'All sources at model reference prices, independent of filters and weekly resets.',
    zh ? '仅含已上报用量。设备在线或有上报记录，仍可能缺少历史用量。' : 'Only reported usage is included. An online device or recent upload may still have gaps.',
  ];
  if (!admin) notes.push(zh ? '超过一个同步间隔未上报的设备标记为待同步。' : 'Devices overdue by one sync interval are marked pending.');
  if (b.estimatedRates) notes.push(zh ? '部分模型使用估算单价。' : 'Some model prices are estimates.');
  const empty = !b.hasUsage ? '<p class="billing-empty">' + (zh ? '暂无用量，未分摊' : 'No usage. Fee unallocated.') + '</p>' : '';
  return empty + '<ul class="billing-list">' + cards + '</ul><p class="billing-note">' + esc(notes.join(' ')) + '</p>';
}

function renderBillingEstimate(b) {
  const box = document.getElementById('billingEstimate');
  const heading = document.getElementById('billingEstimateSummary');
  const body = document.getElementById('billingEstimateBody');
  box.hidden = !b;
  if (!b) {
    heading.textContent = body.textContent = '';
    box.open = false;
    return;
  }
  const zh = lang === 'zh';
  const state = !b.hasUsage ? (zh ? '暂无用量，未分摊' : 'No usage. Fee unallocated.')
    : b.pendingMembers ? (zh ? b.pendingMembers + ' 人待同步' : b.pendingMembers + ' pending') : '';
  heading.innerHTML = '<strong>' + (zh ? '本期预计应摊' : 'Monthly estimate') + '</strong>' +
    '<span class="mono">' + esc(billingRange(b)) + '</span><span><b class="mono">' +
    esc(b.currency + ' ' + billingMoney(b)) + '</b>' + (state ? ' · ' + esc(state) : '') + '</span>';
  body.innerHTML = billingBreakdown(b);
}

const billingEl = id => document.getElementById('billing' + id);
let billingRequest = 0;
let billingPreview = null;

function setBillingSettings(settings) {
  billingEl('Enabled').checked = settings.billingEnabled === true;
  billingEl('Fee').value = settings.monthlyPlanCost || 0;
  billingEl('Currency').value = settings.monthlyPlanCurrency || 'USD';
  billingEl('Day').value = settings.cycleResetDay || 1;
  billingEl('SaveMsg').textContent = '';
  syncBillingFee();
  if (currentAdminTab === 'billing') loadBillingHistory();
}

function syncBillingFee() {
  const fee = billingEl('Fee');
  const step = billingEl('Currency').value === 'JPY' ? '1' : '0.01';
  fee.step = step;
  fee.min = billingEl('Enabled').checked ? step : '0';
}

function clearBillingHistory() {
  billingRequest++;
  billingPreview = null;
  billingEl('Confirm').hidden = true;
  billingEl('Export').hidden = true;
  billingEl('Status').textContent = billingEl('Statement').textContent = '';
  billingEl('Period').textContent = '';
  updateCustomSelectTrigger(billingEl('Period'));
}

async function loadBillingHistory(startMs) {
  if (!hasAdminAuth()) return;
  clearBillingHistory();
  const sequence = billingRequest;
  const status = billingEl('Status');
  const select = billingEl('Period');
  const zh = lang === 'zh';
  status.textContent = zh ? '正在读取账期…' : 'Loading periods…';
  try {
    const res = await adminReq('/api/admin/billing' + (startMs ? '?startMs=' + encodeURIComponent(startMs) : ''));
    if (sequence !== billingRequest || !hasAdminAuth()) return;
    const b = res.statement;
    if (!b) {
      status.textContent = zh ? '暂无账单。启用后可核对已结束的账期。' : 'No statements yet. Enable billing to review closed periods.';
      return;
    }
    const label = p => p.needsReview ? (zh ? '请核对' : 'Review')
      : p.status === 'confirmed' ? (zh ? '已确认' : 'Confirmed') : (zh ? '待确认' : 'Pending');
    for (const p of res.periods) {
      const option = document.createElement('option');
      option.value = String(p.startMs);
      option.textContent = billingDate(p.startMs, p.timezoneOffsetMin) + ' · ' + label(p);
      select.append(option);
    }
    select.value = String(b.startMs);
    updateCustomSelectTrigger(select);
    billingPreview = res;
    const confirmed = res.status === 'confirmed';
    status.textContent = confirmed
      ? (zh ? '已确认于 ' : 'Confirmed on ') + billingDate(res.confirmedAt, b.timezoneOffsetMin, true) +
        (zh ? ' · 只读快照' : ' · Read-only snapshot')
      : (zh ? '待确认 · 补传可能改变金额，确认前请刷新核对。' : 'Pending · Backfills may change amounts. Refresh before confirming.');
    const review = res.needsReview ? '<p class="billing-alert">' +
      (zh ? '确认后用量有变动，请人工核对。原账单及下期金额不受影响。'
          : 'Usage changed after confirmation. Review manually. The original statement and next period are unchanged.') + '</p>' : '';
    const zone = 'UTC' + (b.timezoneOffsetMin >= 0 ? '+' : '') + b.timezoneOffsetMin / 60;
    billingEl('Statement').innerHTML = review + '<div class="billing-row billing-total"><span>' +
      esc(billingRange(b) + ' · ' + zone) + '</span><strong class="mono">' +
      esc(b.currency + ' ' + billingMoney(b)) + '</strong></div>' + billingBreakdown(b, true);
    billingEl('Confirm').hidden = confirmed || !b.hasUsage;
    billingEl('Export').hidden = !confirmed;
  } catch (err) {
    if (sequence === billingRequest) status.textContent = err.message;
  }
}

billingEl('Currency').addEventListener('change', syncBillingFee);
billingEl('Enabled').addEventListener('change', syncBillingFee);
billingEl('Settings').addEventListener('submit', async event => {
  event.preventDefault();
  const msg = billingEl('SaveMsg');
  await withBtnLoading(billingEl('Save'), async () => {
    try {
      const result = await adminReq('/api/admin/settings', { method: 'PATCH', body: JSON.stringify({
        billingEnabled: billingEl('Enabled').checked, monthlyPlanCost: Number(billingEl('Fee').value),
        monthlyPlanCurrency: billingEl('Currency').value, cycleResetDay: Number(billingEl('Day').value),
      }) });
      setBillingSettings(result.settings);
      msg.textContent = lang === 'zh' ? '已保存' : 'Saved';
      await fetchBoard({ silent: true });
    } catch (err) { msg.textContent = err.message; }
  });
});
billingEl('Period').addEventListener('change', event => loadBillingHistory(event.target.value));
billingEl('Reload').addEventListener('click', () => loadBillingHistory(billingEl('Period').value));
billingEl('Confirm').addEventListener('click', async () => {
  const draft = billingPreview;
  if (draft?.status !== 'pending' || !draft.statement?.hasUsage) return;
  const b = draft.statement;
  const zh = lang === 'zh';
  const warning = b.pendingMembers ? (zh ? b.pendingMembers + ' 人的用量可能不完整。' : b.pendingMembers + ' members may have gaps. ') : '';
  const ok = await showConfirmDialog({
    title: t('billingConfirm'),
    message: billingRange(b) + ' · ' + b.currency + ' ' + billingMoney(b) + (zh ? '。' : '. ') + warning +
      (zh ? '确认后无法修改，迟到的用量需人工核对。此操作不收付款。' : 'This is permanent. Review late uploads manually. No payments are made.'),
    confirmText: t('billingConfirm'),
  });
  if (!ok || draft !== billingPreview) return;
  await withBtnLoading(billingEl('Confirm'), async () => {
    try {
      await adminReq('/api/admin/billing/confirm', { method: 'POST',
        body: JSON.stringify({ startMs: b.startMs, revision: draft.revision }) });
      if (draft === billingPreview) await loadBillingHistory(b.startMs);
    } catch (err) {
      if (draft !== billingPreview) return;
      billingEl('Status').textContent = (zh ? '确认失败，请刷新后重新核对。' : 'Refresh and review again. ') + err.message;
      billingEl('Confirm').hidden = true;
    }
  });
});
billingEl('Export').addEventListener('click', async () => {
  const receipt = billingPreview;
  if (receipt?.status !== 'confirmed') return;
  const b = receipt.statement;
  await withBtnLoading(billingEl('Export'), async () => {
    try {
      const response = await fetch('/api/admin/billing/export.csv?startMs=' + b.startMs, {
        headers: { 'X-Requested-With': 'agy-family', ...(adminKey ? { 'X-Admin-Key': adminKey } : {}) },
        credentials: 'same-origin', redirect: 'error',
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const blob = await response.blob();
      if (receipt !== billingPreview) return;
      downloadCsv(blob, 'agy-family-billing-' + billingDate(b.startMs, b.timezoneOffsetMin) + '.csv');
    } catch (err) { billingEl('Status').textContent = err.message; }
  });
});
`;
