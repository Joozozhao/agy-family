// Admin console API client, invite sheet, member/quota/pricing/integrity management handlers.

export const SCRIPT_ADMIN = `// Admin API helpers
async function adminReq(path, opts = {}) {
  const hdrs = { 'Content-Type': 'application/json', 'X-Requested-With': 'agy-family', ...(opts.headers || {}) };
  if (adminKey) hdrs['X-Admin-Key'] = adminKey;
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...opts,
    redirect: 'error',
    headers: hdrs,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || 'HTTP ' + res.status);
  return json;
}

function showInvite(uri, name, opts = {}) {
  latestInviteUri = uri;
  const cliOneLiner = 'npm i -g agy-family && agy-family join "' + uri + '"';
  const box = document.getElementById('newInviteOut');
  box.style.display = 'block';
  const mode = opts?.mode || 'create';
  const headingSuffix =
    mode === 'add-device'
      ? (lang === 'zh'
          ? '新增设备接入命令（仅显示一次 · 保留已登录设备）'
          : 'Additional device setup (shown once · keeps existing devices signed in)')
      : mode === 'rotate'
        ? (lang === 'zh'
            ? '已重置专属接入命令（仅显示一次 · 旧设备已吊销）'
            : 'Rotated 1-line setup (shown once · old devices revoked)')
        : (lang === 'zh'
            ? '专属接入命令（仅显示一次 · 桌面 IDE 与 CLI 通用）'
            : 'Personal 1-line setup (shown once · IDE & CLI)');
  box.innerHTML =
    '<div style="margin-bottom:6px;color:var(--ink);font-family:var(--font-sans);font-weight:600">' + esc(name) + ' — ' +
    headingSuffix + '</div>' +
    '<div id="inviteUriText" style="color:var(--body)">' + esc(cliOneLiner) + '</div>' +
    '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px">' +
      '<button class="btn btn-sm btn-primary" id="copyCliCmdBtn">' + esc(lang === 'zh' ? '复制一行接入命令 (IDE + CLI)' : 'Copy 1-line setup (IDE + CLI)') + '</button>' +
      '<button class="btn btn-sm" id="copyInviteBtn">' + esc(t('copyInvite')) + '</button>' +
    '</div>';
  const bindCopyBtn = (btnId, textToCopy, toastMsg) => {
    const btn = document.getElementById(btnId);
    if (!btn) return;
    const origLabel = btn.textContent;
    btn.addEventListener('click', async () => {
      try {
        await copyText(textToCopy);
        btn.textContent = '✓ ' + t('copied');
        showToast(toastMsg, 'ok');
        setTimeout(() => {
          if (btn.isConnected) btn.textContent = origLabel;
        }, 2200);
      } catch {
        const uriEl = document.getElementById('inviteUriText');
        if (uriEl && window.getSelection) {
          const range = document.createRange();
          range.selectNodeContents(uriEl);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
        }
        showToast(lang === 'zh' ? '已自动全选，请按 Cmd+C / Ctrl+C 复制' : 'Selected — press Cmd+C / Ctrl+C to copy', 'err');
      }
    });
  };
  bindCopyBtn(
    'copyCliCmdBtn',
    cliOneLiner,
    lang === 'zh' ? '已复制一行接入命令到剪贴板' : 'Copied 1-line setup command',
  );
  bindCopyBtn(
    'copyInviteBtn',
    latestInviteUri,
    lang === 'zh' ? '已复制专属邀请码到剪贴板' : 'Copied invite URI',
  );
}

function setAdminUnlockedState(unlocked) {
  if (!unlocked) {
    clearBillingHistory();
    clearTimeout(quotaRefreshTimer);
    quotaRefreshState = null;
    panelQuota = null;
  }
  const modal = document.getElementById('adminModal');
  if (modal) modal.classList.toggle('is-locked', !unlocked);
  const authBox = document.getElementById('adminAuthBox');
  const contentBox = document.getElementById('adminContent');
  const lockBtn = document.getElementById('adminLockBtn');
  if (authBox) authBox.style.display = unlocked ? 'none' : 'block';
  if (contentBox) contentBox.style.display = unlocked ? 'block' : 'none';
  if (lockBtn) lockBtn.style.display = unlocked ? 'inline-flex' : 'none';
}

async function loadAdmin() {
  const authBox = document.getElementById('adminAuthBox');
  const contentBox = document.getElementById('adminContent');
  const loadBox = document.getElementById('adminLoadingBox');
  const loadTxt = document.getElementById('adminLoadingText');
  const showLoader = contentBox && contentBox.style.display === 'none';
  if (showLoader && loadBox) {
    if (loadTxt) loadTxt.textContent = lang === 'zh' ? '正在加载家庭组管理数据...' : 'Loading family console...';
    if (authBox) authBox.style.display = 'none';
    loadBox.classList.add('show');
  }
  let data;
  try {
    data = await adminReq('/api/admin/overview');
  } catch (err) {
    if (loadBox) loadBox.classList.remove('show');
    if (showLoader) setAdminUnlockedState(false);
    throw err;
  }
  if (loadBox) loadBox.classList.remove('show');
  setAdminUnlockedState(true);
  updateAdminHeaderTitle();

  document.getElementById('setBoardTitle').value = data.settings.boardTitle || '';
  setBillingSettings(data.settings);
  const oqaSel = document.getElementById('setOverQuotaAction');
  if (oqaSel) oqaSel.value = ['auto-lock', 'manual-lock', 'notify'].includes(data.settings.overQuotaAction) ? data.settings.overQuotaAction : 'notify';
  const fullSyncChk = document.getElementById('setAutoLockRequireFullSync');
  if (fullSyncChk) fullSyncChk.checked = data.settings.autoLockRequireFullSync === true;
  const amSel = document.getElementById('setAccessMode');
  if (amSel) amSel.value = data.settings.boardAccessMode === 'cli-only' ? 'cli-only' : 'public';
  const meChk = document.getElementById('setMaskEmail');
  if (meChk) meChk.checked = Boolean(data.settings.maskPublicEmail);
  const miChk = document.getElementById('setMaskIp');
  if (miChk) miChk.checked = Boolean(data.settings.maskPublicIp);
  const cmCfg = typeof normalizeClientCleanModeConfig === 'function'
    ? normalizeClientCleanModeConfig(data.settings.cleanModeConfig)
    : {};
  document.querySelectorAll('#cleanModeSwitchList input[data-cm-key]').forEach((inp) => {
    const key = inp.getAttribute('data-cm-key');
    if (key && typeof cmCfg[key] === 'boolean') inp.checked = cmCfg[key];
  });
  const privacyMsgEl = document.getElementById('privacyMsg');
  if (privacyMsgEl) privacyMsgEl.textContent = '';
  const unlimitedPools = Array.isArray(data.settings.unlimitedQuotaPools) ? data.settings.unlimitedQuotaPools : [];
  const ugChk = document.getElementById('setUnlimitedGemini');
  if (ugChk) ugChk.checked = unlimitedPools.includes('gemini');
  const ucChk = document.getElementById('setUnlimitedClaude');
  if (ucChk) ucChk.checked = unlimitedPools.includes('thirdParty');
  if (typeof syncRulesControlsUi === 'function') syncRulesControlsUi();
  const settingsMsgEl = document.getElementById('settingsMsg');
  if (settingsMsgEl) settingsMsgEl.textContent = '';
  document.getElementById('setWarnPct').value = data.settings.warnPct ?? 80;
  document.getElementById('setOfflineHrs').value = data.settings.offlineAlertHours ?? 48;
  const syncIntervalInput = document.getElementById('setSyncInterval');
  if (syncIntervalInput) syncIntervalInput.value = data.settings.syncIntervalSeconds ?? 180;
  const tzSel = document.getElementById('setTimezone');
  const tzVal = String(data.settings.timezoneOffsetMin ?? 480);
  if (!Array.from(tzSel.options).some((o) => o.value === tzVal)) {
    const opt = document.createElement('option');
    opt.value = tzVal;
    opt.textContent = 'UTC' + (Number(tzVal) >= 0 ? '+' : '') + (Number(tzVal) / 60);
    tzSel.appendChild(opt);
  }
  tzSel.value = tzVal;
  document.getElementById('setViewKey').value = data.settings.boardViewKey || '';
  const minVerInput = document.getElementById('setMinClientVer');
  if (minVerInput) minVerInput.value = data.settings.minClientVersion || '';
  const dhUrlInput = document.getElementById('setDeployHookUrl');
  if (dhUrlInput) dhUrlInput.value = data.settings.deployHookUrl || '';
  const dhTokInput = document.getElementById('setDeployHookToken');
  pendingClearDeployHookToken = false;
  if (dhTokInput) {
    dhTokInput.value = '';
    dhTokInput.placeholder = data.settings.deployHookTokenConfigured
      ? (lang === 'zh' ? '已保存 Token（留空保持不变，填新值可覆盖）' : 'Token saved (leave blank to keep)')
      : (lang === 'zh' ? '留空不传（若 Hook 需要 Bearer Token 再填）' : 'Optional Bearer token');
  }
  const dhClrBtn = document.getElementById('clearDeployHookTokenBtn');
  if (dhClrBtn) dhClrBtn.style.display = data.settings.deployHookTokenConfigured ? 'inline-flex' : 'none';
  if (releaseCheckInfo) {
    releaseCheckInfo.deployHookConfigured = Boolean(data.settings.deployHookConfigured);
    try {
      releaseCheckInfo.deployHookHost = data.settings.deployHookUrl ? new URL(data.settings.deployHookUrl).hostname : '';
    } catch {
      releaseCheckInfo.deployHookHost = '';
    }
  }
  document.getElementById('setWebhookType').value = data.settings.webhookType || 'auto';
  document.getElementById('setWebhookUrl').value = data.settings.webhookUrl || '';
  const pc = data.settings.pricingCache;
  const pcEl = document.getElementById('pricingCacheStatus');
  if (pcEl) {
    const cnt = pc && pc.rates ? Object.keys(pc.rates).length : 0;
    pcEl.textContent = cnt > 0
      ? (lang === 'zh'
          ? '当前源：' + (pc.source || 'models.dev') + ' · 已缓存 ' + cnt + ' 个模型 · 更新于 ' + fmtAgo(pc.fetchedAt)
          : 'Source: ' + (pc.source || 'models.dev') + ' · ' + cnt + ' models · ' + fmtAgo(pc.fetchedAt))
      : (lang === 'zh' ? '当前源：内置校准表（点右侧按钮可立即同步 models.dev）' : 'Source: built-in calibrated table');
  }
  if (pendingAdminTab) {
    activateAdminTab(pendingAdminTab);
    pendingAdminTab = '';
  }

  adminMembersCache = data.members || [];
  adminQuotaHistory = data.quotaHistory || null;
  adminMonthlyPlanCost = Number(data.settings?.monthlyPlanCost) || 0;
  adminMonthlyPlanCurrency = data.settings?.monthlyPlanCurrency || 'USD';
  adminBillingResetDay = Math.max(1, Math.min(31, Math.floor(Number(data.settings?.cycleResetDay) || 1)));
  adminMasterPlanTier = String(data.masterSubscriptionQuota?.planTier || '');
  if (batchQuotaOpen) {
    const curSig = computeBatchBaselineSig(getBatchActiveMembers());
    if (curSig !== batchDraftBaselineSig) {
      resetBatchQuotaEditor();
    }
  }
  adminPricingTable = data.pricingTable || [];
  adminCustomPricing = (data.settings.customPricing && typeof data.settings.customPricing === 'object') ? { ...data.settings.customPricing } : {};
  adminQuotaMultipliers = (data.settings.quotaMultipliers && typeof data.settings.quotaMultipliers === 'object') ? { ...data.settings.quotaMultipliers } : {};
  adminServerVersion = data.serverVersion || '';
  adminClientVersionOptions = Array.isArray(data.clientVersionOptions) ? data.clientVersionOptions : [];
  if (typeof syncMinClientVerUi === 'function') syncMinClientVerUi();
  if (document.getElementById('pricingEditorBox')?.classList.contains('open')) {
    renderPricingEditor();
  }

  // Auto-select the next unused palette color for the "Add member" form
  const memberPalette = ['#f54e00', '#1f8a65', '#3b7dd8', '#8b5cf6', '#c08532', '#cf2d56'];
  const usedColorSet = new Set(adminMembersCache.map((m) => String(m.color || '').toLowerCase()));
  const nextAutoColor = memberPalette.find((c) => !usedColorSet.has(c)) || memberPalette[adminMembersCache.length % memberPalette.length];
  const colorInputEl = document.getElementById('newMemberColor');
  if (colorInputEl) {
    colorInputEl.value = nextAutoColor;
    syncColorPresetRing(nextAutoColor);
  }
  const maxMembers = data.maxMembers || 6;
  const seatsHint = document.getElementById('memberSeatsHint');
  if (seatsHint) {
    seatsHint.textContent = adminMembersCache.length + ' / ' + maxMembers + (lang === 'zh' ? ' 席位' : ' seats');
  }
  const activeAdminMembers = adminMembersCache.filter((m) => m.active);
  const pinnedMembers = activeAdminMembers.filter((m) => m.quota_pct != null && Number(m.quota_pct) >= 0);
  const zeroMembers = pinnedMembers.filter((m) => Number(m.quota_pct) === 0);
  const autoMembers = activeAdminMembers.filter((m) => m.quota_pct == null || Number(m.quota_pct) < 0);
  const pinnedSum = Math.round(pinnedMembers.reduce((s, m) => s + (Number(m.quota_pct) || 0), 0) * 10) / 10;
  const remPct = Math.round(Math.max(0, 100 - pinnedSum) * 10) / 10;
  const hasPoolOv = anyActiveHasPoolOverride(activeAdminMembers);
  const gemPinnedSum = hasPoolOv ? sumScopePinned(activeAdminMembers, 'gemini') : pinnedSum;
  const cPinnedSum = hasPoolOv ? sumScopePinned(activeAdminMembers, 'thirdParty') : pinnedSum;
  const poolBreakdownNote = hasPoolOv
    ? ' · G ' + gemPinnedSum + '% / C ' + cPinnedSum + '%'
    : '';
  const anyScopeOver = pinnedSum > 100 || gemPinnedSum > 100 || cPinnedSum > 100;
  const zeroNote = zeroMembers.length > 0
    ? (lang === 'zh' ? ' · ' + zeroMembers.length + ' 人不分配 (0%)' : ' · ' + zeroMembers.length + ' web-only (0%)')
    : '';
  const allocHint = document.getElementById('quotaAllocHint');
  if (allocHint) {
    allocHint.style.color = anyScopeOver ? 'var(--danger)' : 'var(--muted)';
    if (!activeAdminMembers.length) {
      allocHint.textContent = '';
    } else if (pinnedMembers.length === 0 && !hasPoolOv) {
      const eq = Math.round((100 / activeAdminMembers.length) * 10) / 10;
      allocHint.textContent = lang === 'zh'
        ? '总额 100% · 自动均分 (' + eq + '%/人)'
        : '100% total · auto-equal (' + eq + '% each)';
    } else if (pinnedSum > 100) {
      allocHint.textContent = (lang === 'zh'
        ? '当前已分配 ' + pinnedSum + '%（超出 100%，请调低部分成员配额）'
        : pinnedSum + '% allocated (>100%, please lower member quotas)') + zeroNote + poolBreakdownNote;
    } else if (autoMembers.length > 0) {
      const autoEach = Math.round((remPct / autoMembers.length) * 10) / 10;
      allocHint.textContent = (pinnedSum === 0
        ? (lang === 'zh'
            ? '其余 ' + autoMembers.length + ' 人自动均分 100% (' + autoEach + '%/人)'
            : autoMembers.length + ' auto-split 100% (' + autoEach + '% each)')
        : (lang === 'zh'
            ? '已指定 ' + pinnedSum + '% · 剩余可调 ' + remPct + '%（' + autoMembers.length + ' 人自动均分 ' + autoEach + '%/人）'
            : pinnedSum + '% pinned · ' + remPct + '% left (' + autoMembers.length + ' auto-split ' + autoEach + '% each)')) + zeroNote + poolBreakdownNote;
    } else {
      allocHint.textContent = (lang === 'zh'
        ? '已指定 ' + pinnedSum + '% / 100% · 剩余可调 ' + remPct + '%'
        : pinnedSum + '% / 100% pinned · ' + remPct + '% available') + zeroNote + poolBreakdownNote;
    }
  }
  const createBtn = document.getElementById('createMemberBtn');
  if (createBtn) {
    const isFull = adminMembersCache.length >= maxMembers;
    createBtn.dataset.seatFull = isFull ? '1' : '0';
    createBtn.disabled = isFull;
  }
  const hasManager = adminMembersCache.some((m) => m.role === 'manager');
  const newRoleSel = document.getElementById('newMemberRole');
  if (newRoleSel && !hasManager) newRoleSel.value = 'manager';
  else if (newRoleSel) newRoleSel.value = 'member';

  const list = document.getElementById('adminMemberList');
  if (!adminMembersCache.length) {
    list.innerHTML = '<div style="color:var(--muted);font-size:12px">' + (lang === 'zh' ? '暂无家庭成员' : 'No family members yet') + '</div>';
  } else {
    list.innerHTML = adminMembersCache.map((m) => {
      const paused = !m.active;
      const isMgr = m.role === 'manager';
      const effPct = m.effective_quota_pct ?? (m.quota_pct ?? 0);
      const isZeroMember = Number(effPct) === 0 && !m.is_auto_quota;
      const hasPoolOverride = m.quota_pct_gemini != null || m.quota_pct_3p != null;
      const poolHint = hasPoolOverride
        ? ' · G ' + (m.effective_quota_pct_gemini ?? 0) + '% · C ' + (m.effective_quota_pct_3p ?? 0) + '%'
        : '';
      const qHint = m.active
        ? (lang === 'zh'
            ? '份额 ' + effPct + '%' + (isZeroMember ? ' (不分配)' : (m.is_auto_quota ? ' (均分)' : ' (指定)')) + poolHint
            : 'Quota ' + effPct + '%' + (isZeroMember ? ' (none)' : (m.is_auto_quota ? ' (eq)' : ' (pin)')) + poolHint)
        : '';
      const adminEmail = m.email_address || m.email_hint || '';
      const emailInfo = adminEmail ? ' · ' + adminEmail : '';
      const cliVer = m.last_client_version ? String(m.last_client_version) : '';
      const verTag = cliVer
        ? ' ' + renderClientVersionTag(m.last_client_kind, cliVer, adminServerVersion)
        : '';
      const acctAdminTag = m.account_status === 'verified'
        ? ' <span class="ntag ntag-good">' + esc(t('acctVerified')) + '</span>'
        : m.account_status === 'mismatch'
          ? ' <span class="ntag ntag-warn">' + esc(t('acctMismatch')) + '</span>'
          : m.account_status === 'unknown'
            ? ' <span class="ntag ntag-gray">' + esc(t('acctPending')) + '</span>'
            : '';
      const editEmailPh = adminEmail
        ? (lang === 'zh'
            ? '已绑 ' + adminEmail + '（填新邮箱更换，填 - 解绑，留空不变）'
            : 'Bound ' + adminEmail + ' (new email to replace, "-" to unbind)')
        : (lang === 'zh' ? '如：alice@gmail.com（默认看板展示，可设遮挡）' : 'e.g. alice@gmail.com');
      const devs = Array.isArray(m.devices) ? m.devices : [];
      const distinctIps = new Set(devs.map((dv) => dv.lastIp).filter((ip) => ip && ip !== 'local'));
      const multiDevTag = devs.length >= 2
        ? ' <span class="ntag ' + (distinctIps.size >= 2 ? 'ntag-warn' : 'ntag-gray') + '">' + devs.length + (lang === 'zh' ? ' 台设备' : ' dev') + (distinctIps.size >= 2 ? (lang === 'zh' ? ' · 多IP' : ' · multi-IP') : '') + '</span>'
        : '';
      const devListHtml = devs.length
        ? '<div class="admin-dev-list">' + devs.map((dv) => {
            const shortId = '#' + String(dv.deviceId || '').slice(-4);
            const plat = dv.platform || (dv.clientKind === 'extension' ? 'IDE' : 'CLI');
            const ver = dv.clientVersion ? ' v' + dv.clientVersion : '';
            const geo = dv.lastCountry ? (dv.lastCity ? dv.lastCountry + ' · ' + dv.lastCity : dv.lastCountry) : '';
            const ipTxt = dv.lastIp || '—';
            const devLabel = shortId + ' · ' + plat + ver;
            const delLabel = lang === 'zh' ? '删除' : 'Delete';
            const delAria = (lang === 'zh' ? '删除设备 ' : 'Remove device ') + shortId;
            return '<div class="admin-dev-row mono">' +
              '<span style="min-width:0;word-break:break-word">' +
                '<span style="color:var(--muted)">' + esc(shortId) + '</span> · ' +
                esc(plat + ver) + ' · ' +
                '<span class="admin-dev-ip">' + esc(ipTxt) + '</span>' +
                (geo ? ' <span style="color:var(--muted)">(' + esc(geo) + ')</span>' : '') +
              '</span>' +
              '<span class="admin-dev-meta">' +
                '<span style="color:var(--muted)">' + esc(fmtAgo(dv.lastSeenAt)) + '</span>' +
                '<button type="button" class="admin-dev-del" data-act="delete-device" data-id="' + esc(m.id) + '" data-dev-id="' + esc(dv.deviceId) + '" data-dev-label="' + esc(devLabel) + '" data-member-name="' + esc(m.name) + '" aria-label="' + esc(delAria) + '">' + esc(delLabel) + '</button>' +
              '</span>' +
              renderDeviceActivity(dv) +
            '</div>';
          }).join('') + '</div>'
        : '';

      const lockInfo = m.lock || { locked: false, source: 'none', mode: 'auto', rawMode: 'auto', reason: '' };
      const isLockedNow = Boolean(lockInfo.locked);
      const lockAdminTag = renderMemberLockTag(lockInfo, { showExempt: true });
      const curLockMode = lockInfo.mode || 'auto';
      const curLockReason = curLockMode === 'auto' ? '' : m.lock_reason || '';
      const isManualLockedNow = isLockedNow && lockInfo.source === 'manual';
      const manualLockHintHtml = isManualLockedNow
        ? '<label class="quota-unlock-check" data-manual-lock-note="' + esc(m.id) + '">' +
            '<input type="checkbox" data-f="clearManualLock" data-clear-lock-mid="' + esc(m.id) + '" />' +
            '<span>' + esc(lang === 'zh'
              ? '当前为手动锁定，仅调高限额不会自动解锁；勾选则在保存时切回自动策略'
              : 'Currently manually locked — raising quota alone will not unlock; check to restore auto policy on save') + '</span>' +
          '</label>'
        : '';
      const lockActionBtn = !isMgr
        ? (isLockedNow
            ? '<button class="btn btn-sm" data-act="unlock" data-id="' + esc(m.id) + '" data-lock-src="' + esc(lockInfo.source || 'manual') + '" data-lock-until="' + esc(String(Number(lockInfo.until) || 0)) + '">' + esc(t('unlockMember')) + '</button>'
            : '<button class="btn btn-sm" data-act="lock" data-id="' + esc(m.id) + '">' + esc(t('lockMember')) + '</button>')
        : '';

      const curUsageSinceMs = m.usage_since != null && Number.isFinite(Number(m.usage_since)) && Number(m.usage_since) > 0 ? Number(m.usage_since) : null;
      const tzMin = Number.isFinite(Number(data?.settings?.timezoneOffsetMin)) ? Number(data.settings.timezoneOffsetMin) : boardTzOffsetMin;
      const fmtTzTag = (off) => {
        const sign = off >= 0 ? '+' : '-';
        const abs = Math.abs(off);
        const hh = Math.floor(abs / 60);
        const mm = abs % 60;
        return 'UTC' + sign + hh + (mm ? ':' + String(mm).padStart(2, '0') : '');
      };
      const fmtBoardDtInput = (ms) => {
        if (!ms) return '';
        const d = new Date(ms + tzMin * 60_000);
        if (Number.isNaN(d.getTime())) return '';
        const p = (n) => String(n).padStart(2, '0');
        return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + 'T' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
      };
      const usageSinceInputVal = fmtBoardDtInput(curUsageSinceMs);
      const usageSinceMeta = curUsageSinceMs ? (lang === 'zh' ? ' · 起计 ' : ' · since ') + fmtBoardTime(usageStartHour(curUsageSinceMs), tzMin) : '';
      const tzTagStr = fmtTzTag(tzMin);

      return '<div class="member-admin-card" data-mid="' + esc(m.id) + '">' +
        '<div class="member-admin-row">' +
          '<div class="member-admin-info">' +
            '<div class="member-admin-name-row">' +
              '<span class="dot" style="background:' + esc(m.color) + '"></span>' +
              '<strong style="font-weight:600">' + esc(m.name) + '</strong>' +
              (isMgr ? '<span class="ntag ntag-gray">' + esc(t('roleManagerShort')) + '</span>' : '') +
              lockAdminTag +
              acctAdminTag +
              verTag +
              multiDevTag +
              (paused ? '<span class="ntag ntag-warn">' + esc(t('pausedTag')) + '</span>' : '') +
            '</div>' +
            '<div class="member-admin-meta mono">' + esc(fmtAgo(m.last_seen_at)) + (qHint ? ' · ' + esc(qHint) : '') + esc(usageSinceMeta) + esc(emailInfo) + (curLockReason ? ' · ' + esc(curLockReason) : '') + '</div>' +
          '</div>' +
          '<div class="member-admin-actions">' +
            lockActionBtn +
            '<button class="btn btn-sm" data-act="edit" data-id="' + esc(m.id) + '">' + esc(t('edit')) + '</button>' +
            '<button class="btn btn-sm" data-act="toggle" data-id="' + esc(m.id) + '" data-active="' + (m.active ? '1' : '0') + '">' + esc(paused ? t('resume') : t('pause')) + '</button>' +
            (!paused ? '<button class="btn btn-sm" data-act="add-device" data-id="' + esc(m.id) + '" title="' + esc(lang === 'zh' ? '为该成员新增另一台电脑（保留已有设备登录）' : 'Generate an invite for another device without revoking existing logins') + '">' + esc(t('addDeviceInvite')) + '</button>' : '') +
            '<button class="btn btn-sm" data-act="rotate" data-id="' + esc(m.id) + '" title="' + esc(lang === 'zh' ? '吊销全部旧设备并重新生成邀请码' : 'Revoke all existing devices and rotate invite code') + '">' + esc(t('rotate')) + '</button>' +
            '<button class="btn btn-sm btn-danger" data-act="delete" data-id="' + esc(m.id) + '">' + esc(t('del')) + '</button>' +
          '</div>' +
        '</div>' +
        (isManualLockedNow ? '<div class="manual-scope-note">' + esc(manualLockSummary(lockInfo)) + '</div>' : '') +
        renderVersionReports((m.versionReports || []).filter((r) => r.status === 'blocked' || r.status === 'update')) + devListHtml +
        '<div class="member-edit-form" id="edit-form-' + esc(m.id) + '">' +
          '<div class="row-2">' +
            '<div class="field"><label>' + esc(t('name')) + '</label><input data-f="name" value="' + esc(m.name) + '" /></div>' +
            '<div class="field"><label>' + esc(t('roleLbl')) + '</label><select data-f="role"><option value="member"' + (!isMgr ? ' selected' : '') + '>' + esc(t('roleMember')) + '</option><option value="manager"' + (isMgr ? ' selected' : '') + '>' + esc(t('roleManager')) + '</option></select></div>' +
          '</div>' +
          '<div class="row-2">' +
            '<div class="field">' +
              '<div class="quota-field-head">' +
                '<label>' + esc(t('quotaPctLbl')) + '</label>' +
                '<button type="button" class="quota-fill-btn mono" data-act="fill-quota" data-id="' + esc(m.id) + '" data-quota-fill="' + esc(m.id) + '"></button>' +
              '</div>' +
              '<input data-f="quotaPct" data-quota-mid="' + esc(m.id) + '" class="mono" type="number" min="0" max="100" step="0.5" placeholder="' + esc(lang === 'zh' ? '留空自动均分 · 0 = 仅网页端不分配' : 'Blank = auto-equal · 0 = web-only (no share)') + '" value="' + (m.quota_pct ?? '') + '" />' +
              '<div class="quota-live-hint mono" data-quota-hint="' + esc(m.id) + '"></div>' +
            '</div>' +
            '<div class="field"><label>' + esc(t('color')) + '</label><input data-f="color" type="color" value="' + esc(m.color || '#0891b2') + '" style="height:34px;padding:3px" /></div>' +
          '</div>' +
          '<div class="row-2">' +
            '<div class="field"><label>' + esc(t('quotaPctGeminiLbl')) + '</label><input data-f="quotaPctGemini" data-quota-mid="' + esc(m.id) + '" class="mono" type="number" min="0" max="100" step="0.5" placeholder="' + esc(t('poolQuotaPh')) + '" value="' + (m.quota_pct_gemini ?? '') + '" /></div>' +
            '<div class="field"><label>' + esc(t('quotaPct3pLbl')) + '</label><input data-f="quotaPct3p" data-quota-mid="' + esc(m.id) + '" class="mono" type="number" min="0" max="100" step="0.5" placeholder="' + esc(t('poolQuotaPh')) + '" value="' + (m.quota_pct_3p ?? '') + '" /></div>' +
          '</div>' +
          '<div class="quota-live-hint mono" style="margin-top:-4px">' + esc(t('poolQuotaNote')) + '</div>' +
          manualLockHintHtml +
          '<div class="row-2">' +
            '<div class="field"><label>' + esc(t('lockModeLbl')) + '</label><select data-f="lockMode"><option value="auto"' + (curLockMode === 'auto' ? ' selected' : '') + '>' + esc(lang === 'zh' ? '跟随全局策略（默认）' : 'Follow group policy') + '</option><option value="locked"' + (curLockMode === 'locked' ? ' selected' : '') + '>' + esc(lang === 'zh' ? '手动锁定（客户端拦截）' : 'Manual lock (block client)') + '</option><option value="unlocked"' + (curLockMode === 'unlocked' ? ' selected' : '') + '>' + esc(lang === 'zh' ? '豁免自动锁（允许继续用）' : 'Exempt from auto-lock') + '</option></select></div>' +
            '<div class="field"><label>' + esc(t('lockReasonLbl')) + '</label><input data-f="lockReason" maxlength="160" placeholder="' + esc(lang === 'zh' ? '如：本周已超额，周日重置后恢复' : 'e.g. Over weekly share until Sunday reset') + '" value="' + esc(curLockReason) + '" /></div>' +
          '</div>' +
          manualLockFields(m, data.masterSubscriptionQuota) +
          '<div class="field">' +
            '<label>' + esc(t('usageSinceLbl')) + ' <span class="mono" style="opacity:.7">(' + esc(tzTagStr) + ')</span></label>' +
            '<input data-f="usageSince" data-orig-val="' + esc(usageSinceInputVal) + '" data-tz-min="' + esc(String(tzMin)) + '" class="mono" type="datetime-local" value="' + esc(usageSinceInputVal) + '" />' +
            '<div class="quota-live-hint" data-usage-hint aria-live="polite">' + esc(usageStartHint(curUsageSinceMs, tzMin)) + '</div>' +
            '<label class="quota-unlock-check" style="margin-top:6px"><input type="checkbox" data-f="purgeBeforeUsageSince" /><span>' + esc(t('purgeBeforeSinceLbl')) + '</span></label>' +
          '</div>' +
          '<div class="field"><label>' + esc(t('emailLbl')) + '</label><input data-f="email" class="mono" autocomplete="off" placeholder="' + esc(editEmailPh) + '" value="" /></div>' +
          '<div style="display:flex;gap:6px;align-items:center">' +
            '<button class="btn btn-sm btn-primary" data-act="save-edit" data-id="' + esc(m.id) + '">' + esc(t('saveMember')) + '</button>' +
            '<button class="btn btn-sm" data-act="cancel-edit" data-id="' + esc(m.id) + '">' + esc(t('cancel')) + '</button>' +
            '<span data-edit-err="' + esc(m.id) + '" style="font-size:11.5px;color:var(--danger)"></span>' +
          '</div>' +
        '</div>' +
      '</div>';
    }).join('');
  }
  syncNewMemberQuotaHint();
  renderAdminQuotaSummaryBar();
  adminMembersCache.forEach((m) => syncEditMemberQuotaHint(m.id, false));

  renderMasterQuotaPanel(data);
  renderWeeklySnapshotsPanel();
  showQuotaRefresh(data.quotaRefresh);
  syncCustomSelects(document.getElementById('adminOverlay') || document);

  // Live attribution & sync health diagnostics (pinpoints suspects directly inside Audit tab)
  const diagEl = document.getElementById('adminAuditDiag');
  const diag = data.auditDiagnostics || null;
  if (diagEl) {
    if (!diag || (!diag.pools?.length && !diag.members?.length)) {
      diagEl.innerHTML = '';
    } else {
      const headStatus = diag.hasGapWarning
        ? '<span class="ntag ntag-over">' + esc(lang === 'zh' ? '存在未归因缺口' : 'Unattributed gap') + '</span>'
        : diag.suspectCount > 0
          ? '<span class="ntag ntag-warn">' + esc(lang === 'zh' ? diag.suspectCount + ' 人需留意' : diag.suspectCount + ' to watch') + '</span>'
          : '<span class="ntag ntag-good">' + esc(lang === 'zh' ? '全员同步健康' : 'All healthy') + '</span>';
      const poolHtml = (diag.pools || []).length
        ? '<div class="audit-pool-row">' + diag.pools.map((p) => {
            const lbl = lang === 'zh' ? p.labelZh : p.labelEn;
            const txt = lang === 'zh'
              ? lbl + ' 已用 ' + p.consumedPct + '% · 全组已报 $' + Number(p.reportedUsd || 0).toFixed(2) + (p.gapWarning ? '（缺口异常）' : '')
              : lbl + ' used ' + p.consumedPct + '% · reported $' + Number(p.reportedUsd || 0).toFixed(2) + (p.gapWarning ? ' (gap!)' : '');
            return '<span class="audit-pool-chip mono' + (p.gapWarning ? ' is-gap' : '') + '">' + esc(txt) + '</span>';
          }).join('') + '</div>'
        : '';
      const dropCorr = diag.dropCorrelation || null;
      const corrHtml = dropCorr && dropCorr.totalSnapshots > 0
        ? '<div class="audit-pool-row" style="margin-top:4px">' +
            '<span class="audit-pool-chip mono' + (dropCorr.totalSnapshots >= 2 ? ' is-gap' : '') + '">' +
              esc(lang === 'zh'
                ? '近 ' + dropCorr.windowDays + ' 天跨时段掉额交集：累计 ' + dropCorr.totalSnapshots + ' 次未归因掉额快照'
                : dropCorr.windowDays + 'd drop correlation: ' + dropCorr.totalSnapshots + ' unattributed drop snapshot(s)') +
            '</span>' +
          '</div>'
        : '';
      const soloAudit = diag.soloRateAudit || null;
      const soloPoolParts = [];
      if (soloAudit?.pools?.gemini?.samples) {
        soloPoolParts.push('Gemini $' + Number(soloAudit.pools.gemini.medianUsdPerPct || 0).toFixed(2) + '/1%');
      }
      if (soloAudit?.pools?.thirdParty?.samples) {
        soloPoolParts.push('Claude $' + Number(soloAudit.pools.thirdParty.medianUsdPerPct || 0).toFixed(2) + '/1%');
      }
      const soloHtml = soloAudit && soloAudit.totalSamples > 0
        ? '<div class="audit-pool-row" style="margin-top:4px">' +
            '<span class="audit-pool-chip mono' + (soloAudit.flaggedCount > 0 ? ' is-gap' : '') + '">' +
              esc(lang === 'zh'
                ? '近 ' + soloAudit.windowDays + ' 天单人掉额换算样本：共 ' + soloAudit.totalSamples + ' 次' + (soloPoolParts.length ? '（' + soloPoolParts.join(' · ') + '）' : '')
                : soloAudit.windowDays + 'd solo-rate baseline: ' + soloAudit.totalSamples + ' sample(s)' + (soloPoolParts.length ? ' (' + soloPoolParts.join(' · ') + ')' : '')) +
            '</span>' +
          '</div>'
        : '';
      const memHtml = (diag.members || []).length
        ? '<div class="audit-member-grid">' + diag.members.map((m) => {
            const isSuspect = m.riskScore > 0;
            const badgeCls = m.status === 'alert' ? 'ntag-over' : isSuspect ? 'ntag-warn' : 'ntag-good';
            const badgeTxt = lang === 'zh' ? m.statusLabelZh : m.statusLabelEn;
            const reasonTxt = lang === 'zh' ? m.reasonZh : m.reasonEn;
            const metaTxt = (m.clientVersion ? 'v' + m.clientVersion + ' · ' : '') + (m.lastSeenAt ? fmtAgo(m.lastSeenAt) : (lang === 'zh' ? '从未同步' : 'never'));
            const corrPill = (Number(m.dropTotal) > 0 && Number(m.dropHits) > 0)
              ? '<span class="ntag ' + (m.dropCorrelationPct >= 60 && m.dropHits >= 2 ? 'ntag-over' : 'ntag-warn') + ' mono" title="' +
                  esc(lang === 'zh'
                    ? '近14天未归因掉额期间：切号 ' + (m.dropBreakdown?.mismatch || 0) + ' · 0上报 ' + (m.dropBreakdown?.ghost || 0) + ' · 离线 ' + (m.dropBreakdown?.offline || 0)
                    : 'During 14d drops: mismatch ' + (m.dropBreakdown?.mismatch || 0) + ', ghost ' + (m.dropBreakdown?.ghost || 0) + ', offline ' + (m.dropBreakdown?.offline || 0)) +
                '">' + esc((lang === 'zh' ? '掉额重合 ' : 'Overlap ') + m.dropHits + '/' + m.dropTotal + ' (' + m.dropCorrelationPct + '%)') + '</span>'
              : '';
            const sr = m.soloRate || null;
            const soloPill = sr && sr.samples >= 2 && sr.peerUsdPerPct > 0
              ? '<span class="ntag ' + (sr.flagged ? (sr.severity === 'high' ? 'ntag-over' : 'ntag-warn') : 'ntag-good') + ' mono" title="' +
                  esc(lang === 'zh'
                    ? (sr.pool === 'gemini' ? 'Gemini 池' : 'Claude 池') + '单人掉额换算：中位 $' + Number(sr.usdPerPct).toFixed(2) + '/1% vs 同组基准 $' + Number(sr.peerUsdPerPct).toFixed(2) + '/1%（' + sr.samples + ' 次样本，累计 -' + sr.dropPctTotal + '%）'
                    : (sr.pool === 'gemini' ? 'Gemini' : 'Claude') + ' solo rate: $' + Number(sr.usdPerPct).toFixed(2) + '/1% vs peer $' + Number(sr.peerUsdPerPct).toFixed(2) + '/1% (' + sr.samples + ' samples, -' + sr.dropPctTotal + '%)') +
                '">' + esc((sr.flagged ? (lang === 'zh' ? '换算偏低 ' : 'Low rate ') : (lang === 'zh' ? '单人 ' : 'Solo ')) + '$' + Number(sr.usdPerPct).toFixed(2) + '/1% (' + Number(sr.ratio || 0).toFixed(2) + '× · ' + sr.samples + (lang === 'zh' ? '次)' : ')')) + '</span>'
              : '';
            return '<div class="audit-member-row' + (isSuspect ? ' is-suspect' : '') + '">' +
              '<div style="min-width:0;flex:1">' +
                '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">' +
                  '<strong style="color:var(--ink)">' + esc(m.name) + '</strong>' +
                  '<span class="ntag ' + badgeCls + '">' + esc(badgeTxt) + '</span>' +
                  corrPill +
                  soloPill +
                  '<span class="mono" style="font-size:10.5px;color:var(--muted)">' + esc(metaTxt) + '</span>' +
                '</div>' +
                '<div style="font-size:11px;color:var(--body);margin-top:2px">' + esc(reasonTxt) + '</div>' +
              '</div>' +
              '<div class="mono" style="font-weight:600;color:var(--ink);flex-shrink:0">$' + Number(m.cycleUsd || 0).toFixed(2) + '</div>' +
            '</div>';
          }).join('') + '</div>'
        : '';
      diagEl.innerHTML =
        '<div class="audit-diag-box">' +
          '<div class="audit-diag-head">' +
            '<span>' + esc(lang === 'zh' ? '实时对账与责任人排查（本轮周周期）' : 'Live Attribution & Member Sync Health (Current Cycle)') + '</span>' +
            headStatus +
          '</div>' +
          poolHtml +
          corrHtml +
          soloHtml +
          memHtml +
        '</div>';
    }
  }

  // Integrity events
  const intEvents = data.integrityEvents || [];
  const intEl = document.getElementById('adminIntegrityList');
  if (!intEvents.length) {
    intEl.innerHTML = '<div style="font-size:12px;color:var(--good)">' + (lang === 'zh' ? '暂无风险异常记录，用量防篡改保护运行正常。' : 'No risk anomalies detected. Usage tamper protection is active.') + '</div>';
  } else {
    intEl.innerHTML = intEvents.slice(0, 15).map((ev) => {
      const desc = describeIntegrityEvent(ev);
      const evCls = ev.severity === 'high' ? 'ntag-over' : ev.severity === 'info' ? 'ntag-gray' : 'ntag-warn';
      return '<div class="log-row"><div style="min-width:0;flex:1"><span class="ntag ' + evCls + '" title="' + esc(ev.kind) + '">' + esc(desc.tag) + '</span> ' + esc(desc.summary) +
        (desc.explain ? '<div style="font-size:11px;color:var(--body);margin-top:3px;line-height:1.45">' + esc(desc.explain) + '</div>' : '') +
        '<div style="font-size:11px;color:var(--muted);margin-top:3px" class="mono">' + esc(new Date(ev.detected_at).toLocaleString()) + '</div></div>' +
        '<button class="btn btn-sm btn-danger" style="width:27px;padding:0;flex-shrink:0" data-del-int="' + esc(ev.id) + '" aria-label="Delete">✕</button></div>';
    }).join('');
  }

  // Alert log
  const alerts = data.alerts || [];
  const alertEl = document.getElementById('adminAlertsList');
  if (!alerts.length) {
    alertEl.innerHTML = '<div style="font-size:12px;color:var(--muted)">' + (lang === 'zh' ? '暂无通知记录' : 'No alerts sent yet') + '</div>';
  } else {
    alertEl.innerHTML = alerts.slice(0, 12).map((a) =>
      '<div class="log-row"><div><div style="font-weight:500">' + esc(a.summary) + '</div><div style="font-size:11px;color:var(--muted);margin-top:2px" class="mono">' + esc(a.kind) + ' · ' + esc(new Date(a.sent_at).toLocaleString()) + '</div></div></div>'
    ).join('');
  }
  if (pendingAdminFocus) {
    const focusTarget = pendingAdminFocus;
    pendingAdminFocus = '';
    focusAdminTargetField(focusTarget);
  }
}

function focusAdminTargetField(target) {
  if (target !== 'deployHook') return;
  const adv = document.getElementById('advancedRulesDetails');
  if (adv) adv.open = true;
  const inp = document.getElementById('setDeployHookUrl');
  if (!inp) return;
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      inp.scrollIntoView({ behavior: 'smooth', block: 'center' });
      inp.focus({ preventScroll: true });
      if (typeof inp.select === 'function') inp.select();
      inp.classList.remove('field-flash');
      void inp.offsetWidth;
      inp.classList.add('field-flash');
      setTimeout(() => inp.classList.remove('field-flash'), 1200);
    });
  });
}
function syncColorPresetRing(hex) {
  const norm = String(hex || '').toLowerCase();
  document.querySelectorAll('#colorPresets button[data-pick-color]').forEach((b) => {
    b.classList.toggle('active', b.getAttribute('data-pick-color').toLowerCase() === norm);
  });
}
document.getElementById('colorPresets').addEventListener('click', (e) => {
  const dot = e.target.closest('button[data-pick-color]');
  if (!dot) return;
  const c = dot.getAttribute('data-pick-color');
  document.getElementById('newMemberColor').value = c;
  syncColorPresetRing(c);
});
document.getElementById('newMemberColor').addEventListener('input', (e) => {
  syncColorPresetRing(e.target.value);
});

// Settings modal sidebar switching
function activateAdminTab(tab) {
  if (typeof closeMinClientVerMenu === 'function') closeMinClientVerMenu(false);
  currentAdminTab = tab;
  if (tab === 'billing' && hasAdminAuth()) loadBillingHistory();
  if (tab === 'master' && quotaRefreshState) showQuotaRefresh(quotaRefreshState);
  if (tab !== 'master') clearTimeout(quotaRefreshTimer);
  document.querySelectorAll('#adminTabs button').forEach((b) => b.classList.toggle('active', b.getAttribute('data-tab') === tab));
  document.querySelectorAll('.tab-pane').forEach((p) => p.classList.toggle('active', p.id === 'pane-' + tab));
  updateAdminHeaderTitle();
}
document.getElementById('adminTabs').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-tab]');
  if (!btn) return;
  if (!hasAdminAuth()) return;
  activateAdminTab(btn.getAttribute('data-tab'));
});

document.getElementById('masterQuotaBtn')?.addEventListener('click', () => {
  pendingAdminTab = 'master';
  pendingAdminFocus = '';
  document.getElementById('adminBtn').click();
  if (hasAdminAuth()) activateAdminTab('master');
});

function syncLegendActiveState() {
  document.querySelectorAll('#ribbonStrip [data-jump-member]').forEach((el) => {
    const active = Boolean(expandedMemberId && el.getAttribute('data-jump-member') === expandedMemberId);
    el.classList.toggle('is-active', active);
    el.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

function toggleMemberExpand(id) {
  expandedMemberId = expandedMemberId === id ? null : id;
  if (!expandedMemberId) {
    focusedMemberDetail = null;
  }
  if (lastBoardData) {
    renderMemberRows(lastBoardData);
    syncLegendActiveState();
    if (expandedMemberId) {
      const targetRow = Array.from(document.querySelectorAll('#memberRows tr.member-row')).find(
        (r) => r.getAttribute('data-member-id') === expandedMemberId,
      );
      if (targetRow && typeof targetRow.scrollIntoView === 'function') {
        targetRow.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
      loadMemberDetail(expandedMemberId);
    } else {
      renderActivityChart(lastBoardData);
      renderModelBreakdown(lastBoardData);
    }
  } else {
    syncLegendActiveState();
    fetchBoard();
  }
}

document.getElementById('telemetryFocusChip')?.addEventListener('click', () => {
  expandedMemberId = null;
  focusedMemberDetail = null;
  if (lastBoardData) {
    renderMemberRows(lastBoardData);
    syncLegendActiveState();
    renderActivityChart(lastBoardData);
    renderModelBreakdown(lastBoardData);
  } else {
    syncLegendActiveState();
  }
});

document.getElementById('shareLegend')?.addEventListener('click', (e) => {
  const jumpBtn = e.target.closest('[data-jump-member]');
  if (jumpBtn) {
    const id = jumpBtn.getAttribute('data-jump-member');
    if (id) toggleMemberExpand(id);
    return;
  }
  const btn = e.target.closest('button[data-quick-period]');
  if (!btn) return;
  const nextP = btn.getAttribute('data-quick-period') || 'yesterday';
  period = nextP;
  customFrom = '';
  customTo = '';
  if (!chartModeManual) {
    chartMode = (period === 'today' || period === 'yesterday') ? 'hourly' : 'daily';
  }
  updateRangeTriggerLabel(null);
  fetchBoard({ triggerBtn: document.getElementById('rangeTrigger') });
});

function renderPricingEditor() {
  const listEl = document.getElementById('pricingEditorList');
  if (!listEl) return;
  const q = (document.getElementById('pricingSearchInput')?.value || '').trim().toLowerCase();
  const rows = (adminPricingTable || []).filter((r) => !q || r.id.includes(q) || String(r.label || '').toLowerCase().includes(q));
  if (!rows.length) {
    listEl.innerHTML = '<div style="font-size:11.5px;color:var(--muted);padding:6px 2px">' + (lang === 'zh' ? '无匹配模型' : 'No matching models') + '</div>';
    return;
  }
  listEl.innerHTML = rows.slice(0, 60).map((r) => {
    const badgeCls = r.isCustom ? 'ntag-warn' : r.source === 'builtin' ? 'ntag-gray' : 'ntag-good';
    const badgeTxt = r.isCustom ? (lang === 'zh' ? '自定义单价' : 'custom rate') : r.source;
    const qm = Number(r.quotaMultiplier) > 0 ? Number(r.quotaMultiplier) : 1;
    const showMultBadge = Math.abs(qm - 1) > 1e-6 || r.isCustomMultiplier;
    const multSuffix = r.isCustomMultiplier
      ? (lang === 'zh' ? ' · 自定义' : ' · custom')
      : r.isInheritedMultiplier && r.quotaMultiplierSource === 'custom'
        ? (lang === 'zh' ? ' · 继承' : ' · inherited')
        : '';
    const multBadgeTxt = (lang === 'zh' ? '额度 ' : 'Quota ') + fmtQuotaMult(qm) + multSuffix;
    const multBadgeTip = lang === 'zh'
      ? '订阅池额度扣费倍率（默认 ' + fmtQuotaMult(r.defaultQuotaMultiplier ?? 1) + '，仅影响共享周池分摊权重，不影响参考美元）'
      : 'Subscription quota weight (default ' + fmtQuotaMult(r.defaultQuotaMultiplier ?? 1) + ', pool share only)';
    const multBadgeHtml = showMultBadge
      ? '<span class="ntag ntag-warn" title="' + esc(multBadgeTip) + '">' + esc(multBadgeTxt) + '</span>'
      : '';
    const resetPriceBtn = r.isCustom
      ? '<button type="button" class="btn btn-sm btn-danger" data-pact="reset-price" data-pid="' + esc(r.id) + '">' + esc(r.isCustomMultiplier ? (lang === 'zh' ? '恢复单价' : 'Reset rate') : (lang === 'zh' ? '恢复' : 'Reset')) + '</button>'
      : '';
    const resetMultBtn = r.isCustomMultiplier
      ? '<button type="button" class="btn btn-sm btn-danger" data-pact="reset-mult" data-pid="' + esc(r.id) + '">' + esc(r.isCustom ? (lang === 'zh' ? '恢复倍率' : 'Reset mult') : (lang === 'zh' ? '恢复' : 'Reset')) + '</button>'
      : '';
    const isEditing = editingPriceId === r.id;
    const editForm = isEditing
      ? '<div class="pricing-edit-inline" data-edit-row="' + esc(r.id) + '">' +
          '<input type="number" step="0.01" min="0.001" data-pf="input" value="' + esc(r.input) + '" placeholder="In $/1M" title="Input $/1M" />' +
          '<input type="number" step="0.01" min="0.001" data-pf="output" value="' + esc(r.output) + '" placeholder="Out $/1M" title="Output $/1M" />' +
          '<input type="number" step="0.001" min="0" data-pf="cacheRead" value="' + esc(r.cacheRead) + '" placeholder="Cache $/1M" title="Cache Read $/1M" />' +
          '<input type="number" step="0.01" min="0.01" max="100" data-pf="quotaMultiplier" value="' + esc(qm) + '" placeholder="' + esc(lang === 'zh' ? '倍率 ×' : 'Mult ×') + '" title="' + esc(multBadgeTip) + '" />' +
          '<button type="button" class="btn btn-sm btn-primary" data-pact="save" data-pid="' + esc(r.id) + '">' + esc(t('saveMember')) + '</button>' +
        '</div>'
      : '';
    return '<div class="pricing-item" style="flex-direction:column;align-items:stretch">' +
      '<div style="display:flex;align-items:center;justify-content:space-between;gap:4px 8px;flex-wrap:wrap">' +
        '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;flex:1 1 200px;line-height:1.35">' +
          '<strong style="font-weight:500;word-break:break-word">' + esc(r.label) + '</strong>' +
          '<span class="ntag ' + badgeCls + '">' + esc(badgeTxt) + '</span>' +
          multBadgeHtml +
        '</div>' +
        '<div style="display:flex;align-items:center;gap:6px;flex-shrink:0;margin-left:auto">' +
          '<span class="mono" style="color:var(--body)">' + esc(fmtRateShort(r)) + '</span>' +
          '<button type="button" class="btn btn-sm" data-pact="edit" data-pid="' + esc(r.id) + '">' + esc(isEditing ? t('cancel') : (lang === 'zh' ? '编辑' : 'Edit')) + '</button>' +
          resetPriceBtn +
          resetMultBtn +
        '</div>' +
      '</div>' +
      editForm +
    '</div>';
  }).join('');
}

document.getElementById('togglePricingEditorBtn')?.addEventListener('click', () => {
  const box = document.getElementById('pricingEditorBox');
  if (!box) return;
  box.classList.toggle('open');
  if (box.classList.contains('open')) renderPricingEditor();
});
document.getElementById('pricingSearchInput')?.addEventListener('input', () => renderPricingEditor());
document.getElementById('pricingEditorList')?.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-pact]');
  if (!btn) return;
  const act = btn.getAttribute('data-pact');
  const pid = btn.getAttribute('data-pid');
  if (!pid) return;
  if (act === 'edit') {
    editingPriceId = editingPriceId === pid ? '' : pid;
    renderPricingEditor();
    return;
  }
  if (act === 'save') {
    const row = document.querySelector('[data-edit-row="' + pid + '"]');
    if (!row) return;
    const inp = Number(row.querySelector('[data-pf="input"]').value);
    const out = Number(row.querySelector('[data-pf="output"]').value);
    const cr = Number(row.querySelector('[data-pf="cacheRead"]').value);
    const multEl = row.querySelector('[data-pf="quotaMultiplier"]');
    const mult = multEl ? Number(multEl.value) : 1;
    if (!Number.isFinite(inp) || inp <= 0 || !Number.isFinite(out) || out <= 0 || !Number.isFinite(cr) || cr < 0) {
      showToast(lang === 'zh' ? '请输入有效的正数单价' : 'Invalid rate values', 'err');
      return;
    }
    if (!Number.isFinite(mult) || mult < 0.01 || mult > 100) {
      showToast(lang === 'zh' ? '额度倍率须在 0.01 到 100 之间' : 'Quota multiplier must be between 0.01 and 100', 'err');
      return;
    }
    const existingEntry = (adminPricingTable || []).find((x) => x.id === pid);
    const priceChanged =
      !existingEntry ||
      Math.abs(inp - Number(existingEntry.input)) > 1e-6 ||
      Math.abs(out - Number(existingEntry.output)) > 1e-6 ||
      Math.abs(cr - Number(existingEntry.cacheRead)) > 1e-6;
    const cleanMult = Math.round(mult * 10000) / 10000;
    const curMult = Number(existingEntry?.quotaMultiplier ?? 1);
    const multChanged = !existingEntry || Math.abs(cleanMult - curMult) > 1e-6;
    if (!priceChanged && !multChanged) {
      editingPriceId = '';
      renderPricingEditor();
      return;
    }
    const patchPayload = {};
    if (multChanged) {
      const fallbackMult = Number(existingEntry?.fallbackQuotaMultiplier ?? existingEntry?.defaultQuotaMultiplier ?? 1);
      const nextMultipliers = { ...(adminQuotaMultipliers || {}) };
      if (Math.abs(cleanMult - fallbackMult) > 1e-6) {
        nextMultipliers[pid] = cleanMult;
      } else {
        delete nextMultipliers[pid];
      }
      patchPayload.quotaMultipliers = Object.keys(nextMultipliers).length ? nextMultipliers : null;
    }
    if (priceChanged) {
      const nextCustom = {
        ...(adminCustomPricing || {}),
        [pid]: { label: existingEntry?.label || pid, input: inp, output: out, cacheRead: cr, cacheWrite: inp },
      };
      patchPayload.customPricing = Object.keys(nextCustom).length ? nextCustom : null;
    }
    await withBtnLoading(btn, async () => {
      await adminReq('/api/admin/settings', { method: 'PATCH', body: JSON.stringify(patchPayload) });
      editingPriceId = '';
      showToast(lang === 'zh' ? '已保存模型单价 / 额度倍率并重算看板' : 'Saved model rate / quota weight');
      await loadAdmin();
      await fetchBoard({ silent: true });
    });
    return;
  }
  if (act === 'reset-price' || act === 'reset-mult') {
    const patchPayload = {};
    if (act === 'reset-price') {
      const nextCustom = { ...(adminCustomPricing || {}) };
      delete nextCustom[pid];
      patchPayload.customPricing = Object.keys(nextCustom).length ? nextCustom : null;
    } else {
      const nextMultipliers = { ...(adminQuotaMultipliers || {}) };
      delete nextMultipliers[pid];
      patchPayload.quotaMultipliers = Object.keys(nextMultipliers).length ? nextMultipliers : null;
    }
    await withBtnLoading(btn, async () => {
      await adminReq('/api/admin/settings', {
        method: 'PATCH',
        body: JSON.stringify(patchPayload),
      });
      showToast(
        act === 'reset-price'
          ? (lang === 'zh' ? '已恢复默认在线单价' : 'Restored default rate')
          : (lang === 'zh' ? '已恢复默认额度倍率' : 'Restored default quota weight'),
      );
      await loadAdmin();
      await fetchBoard({ silent: true });
    });
  }
});

document.getElementById('shareRibbon').addEventListener('click', (e) => {
  const seg = e.target.closest('[data-jump-member]');
  if (!seg) return;
  const id = seg.getAttribute('data-jump-member');
  if (!id) return;
  toggleMemberExpand(id);
});

document.getElementById('memberRows').addEventListener('click', async (e) => {
  const dismissBtn = e.target.closest('button[data-dismiss-int]');
  if (dismissBtn) {
    e.stopPropagation();
    const evId = dismissBtn.getAttribute('data-dismiss-int');
    const mid = dismissBtn.getAttribute('data-dismiss-mid');
    if (!evId) return;
    await withBtnLoading(dismissBtn, async () => {
      try {
        await adminReq('/api/admin/integrity/' + encodeURIComponent(evId), { method: 'DELETE' });
        showToast(lang === 'zh' ? '已忽略该条审计提示' : 'Audit notice dismissed');
        await fetchBoard({ silent: true });
        if (mid && expandedMemberId === mid) await loadMemberDetail(mid, { silent: true });
      } catch (err) {
        showToast(err.message || (lang === 'zh' ? '忽略失败' : 'Dismiss failed'), 'err');
      }
    });
    return;
  }
  const row = e.target.closest('tr.member-row');
  if (!row) return;
  const id = row.getAttribute('data-member-id');
  if (!id) return;
  toggleMemberExpand(id);
});

function roundQuota1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

const ADMIN_QUOTA_SCOPES = [
  { key: 'total', col: 'quota_pct', payloadField: 'quotaPct', zh: '默认', en: 'Default', fullZh: '默认总份额', fullEn: 'Default share' },
  { key: 'gemini', col: 'quota_pct_gemini', payloadField: 'quotaPctGemini', zh: 'Gemini', en: 'Gemini', fullZh: 'Gemini 池', fullEn: 'Gemini pool' },
  { key: 'thirdParty', col: 'quota_pct_3p', payloadField: 'quotaPct3p', zh: 'Claude', en: 'Claude', fullZh: 'Claude 池', fullEn: 'Claude pool' },
];

function getScopeMeta(scopeKey) {
  return ADMIN_QUOTA_SCOPES.find((s) => s.key === scopeKey) || ADMIN_QUOTA_SCOPES[0];
}

function parseQuotaValOrNull(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? (n === 0 ? 0 : roundQuota1(n)) : null;
}

function memberEffectiveScopePin(m, scopeKey) {
  if (!m) return null;
  if (scopeKey === 'gemini') {
    const g = parseQuotaValOrNull(m.quota_pct_gemini);
    return g !== null ? g : parseQuotaValOrNull(m.quota_pct);
  }
  if (scopeKey === 'thirdParty') {
    const c = parseQuotaValOrNull(m.quota_pct_3p);
    return c !== null ? c : parseQuotaValOrNull(m.quota_pct);
  }
  return parseQuotaValOrNull(m.quota_pct);
}

function memberHasPoolOverride(m) {
  return parseQuotaValOrNull(m?.quota_pct_gemini) !== null || parseQuotaValOrNull(m?.quota_pct_3p) !== null;
}

function anyActiveHasPoolOverride(members) {
  return (members || []).some((m) => m && m.active && memberHasPoolOverride(m));
}

function sumScopePinned(members, scopeKey, excludeId = null) {
  let sum = 0;
  for (const m of members || []) {
    if (!m || !m.active) continue;
    if (excludeId && m.id === excludeId) continue;
    const v = memberEffectiveScopePin(m, scopeKey);
    if (v !== null) sum += v;
  }
  return roundQuota1(sum);
}

function computeQuotaBudget(excludeId, scopeKey = 'total') {
  let otherPinnedSum = 0;
  let otherAutoCount = 0;
  for (const m of adminMembersCache || []) {
    if (!m || !m.active) continue;
    if (excludeId && m.id === excludeId) continue;
    const v = memberEffectiveScopePin(m, scopeKey);
    if (v !== null) {
      otherPinnedSum += v;
    } else {
      otherAutoCount += 1;
    }
  }
  otherPinnedSum = roundQuota1(otherPinnedSum);
  const maxAllowed = roundQuota1(Math.max(0, 100 - otherPinnedSum));
  return { otherPinnedSum, otherAutoCount, maxAllowed };
}

function parseDraftNumberField(rawStr) {
  const trimmed = String(rawStr ?? '').trim();
  if (trimmed === '') return { valid: true, isBlank: true, val: null };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0 || n > 100) return { valid: false, isBlank: false, val: n };
  return { valid: true, isBlank: false, val: n === 0 ? 0 : roundQuota1(n) };
}

function evaluateQuotaDraft(rawStr, excludeId, poolDraft = null) {
  const baseBudget = computeQuotaBudget(excludeId, 'total');
  const gBudget = computeQuotaBudget(excludeId, 'gemini');
  const cBudget = computeQuotaBudget(excludeId, 'thirdParty');
  const gField = poolDraft ? parseDraftNumberField(poolDraft.geminiRaw) : { valid: true, isBlank: true, val: null };
  const cField = poolDraft ? parseDraftNumberField(poolDraft.thirdPartyRaw) : { valid: true, isBlank: true, val: null };

  // When a member has no pool override on Gemini / Claude, their default quota_pct also counts toward that pool.
  let effectiveMaxAllowed = baseBudget.maxAllowed;
  let limitingScope = 'total';
  if (gField.isBlank && gBudget.maxAllowed < effectiveMaxAllowed) {
    effectiveMaxAllowed = gBudget.maxAllowed;
    limitingScope = 'gemini';
  }
  if (cField.isBlank && cBudget.maxAllowed < effectiveMaxAllowed) {
    effectiveMaxAllowed = cBudget.maxAllowed;
    limitingScope = 'thirdParty';
  }
  const budget = { ...baseBudget, maxAllowed: effectiveMaxAllowed, limitingScope };

  if (!gField.valid || !cField.valid) {
    return {
      valid: false,
      isBlank: false,
      val: null,
      ...budget,
      totalAfter: baseBudget.otherPinnedSum,
      remainingAfter: effectiveMaxAllowed,
      overBy: 0,
      tone: 'is-over',
      text: lang === 'zh' ? '独立池份额须为 0–100 之间的有效数字' : 'Pool shares must be valid numbers between 0 and 100',
    };
  }
  if (!gField.isBlank && roundQuota1(gBudget.otherPinnedSum + gField.val) > 100) {
    const gTotal = roundQuota1(gBudget.otherPinnedSum + gField.val);
    const overBy = roundQuota1(gTotal - 100);
    return {
      valid: false,
      isBlank: false,
      val: gField.val,
      ...budget,
      totalAfter: gTotal,
      remainingAfter: 0,
      overBy,
      tone: 'is-over',
      text: lang === 'zh'
        ? 'Gemini 池超出 ' + overBy + '%！总计 ' + gTotal + '% / 100%（其他成员已占 ' + gBudget.otherPinnedSum + '%，最多可设 ' + gBudget.maxAllowed + '%）'
        : 'Gemini pool exceeds by ' + overBy + '%! Total ' + gTotal + '% / 100% (max ' + gBudget.maxAllowed + '%)',
    };
  }
  if (!cField.isBlank && roundQuota1(cBudget.otherPinnedSum + cField.val) > 100) {
    const cTotal = roundQuota1(cBudget.otherPinnedSum + cField.val);
    const overBy = roundQuota1(cTotal - 100);
    return {
      valid: false,
      isBlank: false,
      val: cField.val,
      ...budget,
      totalAfter: cTotal,
      remainingAfter: 0,
      overBy,
      tone: 'is-over',
      text: lang === 'zh'
        ? 'Claude 池超出 ' + overBy + '%！总计 ' + cTotal + '% / 100%（其他成员已占 ' + cBudget.otherPinnedSum + '%，最多可设 ' + cBudget.maxAllowed + '%）'
        : 'Claude pool exceeds by ' + overBy + '%! Total ' + cTotal + '% / 100% (max ' + cBudget.maxAllowed + '%)',
    };
  }

  const trimmed = String(rawStr ?? '').trim();
  const limMeta = getScopeMeta(limitingScope);
  const limNote = limitingScope !== 'total'
    ? (lang === 'zh' ? '（受 ' + limMeta.fullZh + ' 上限 ' + effectiveMaxAllowed + '% 约束）' : ' (capped by ' + limMeta.fullEn + ' max ' + effectiveMaxAllowed + '%)')
    : '';
  if (trimmed === '') {
    const autoCount = baseBudget.otherAutoCount + 1;
    const each = autoCount > 0 ? roundQuota1(baseBudget.maxAllowed / autoCount) : 0;
    const text = effectiveMaxAllowed <= 0
      ? (limitingScope !== 'total'
          ? (lang === 'zh'
              ? limMeta.fullZh + '已被其他成员占满 100%（默认留空自动均分，或先调低其他成员的 ' + limMeta.fullZh + ' 覆盖）'
              : limMeta.fullEn + ' is already pinned 100% (leave blank or lower other ' + limMeta.fullEn + ' overrides)')
          : (lang === 'zh'
              ? '其余成员已占满 100%（可留空均分或设为 0% 仅网页端）'
              : 'Others already pinned 100% (leave blank or set 0% web-only)'))
      : (lang === 'zh'
          ? '当前可分配剩余 ' + effectiveMaxAllowed + '%' + limNote + '（留空则 ' + autoCount + ' 人自动均分，约 ' + each + '%/人）'
          : effectiveMaxAllowed + '% available' + limNote + ' (blank splits across ' + autoCount + ', ~' + each + '% each)');
    return {
      valid: true,
      isBlank: true,
      val: null,
      ...budget,
      totalAfter: baseBudget.otherPinnedSum,
      remainingAfter: effectiveMaxAllowed,
      overBy: 0,
      tone: '',
      text,
    };
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) {
    return {
      valid: false,
      isBlank: false,
      val: n,
      ...budget,
      totalAfter: baseBudget.otherPinnedSum,
      remainingAfter: effectiveMaxAllowed,
      overBy: 0,
      tone: 'is-over',
      text: lang === 'zh' ? '请输入 0–100 之间的有效数字' : 'Enter a valid number between 0 and 100',
    };
  }
  const val = n === 0 ? 0 : roundQuota1(n);
  const totalAfter = roundQuota1(baseBudget.otherPinnedSum + val);
  const gAfter = gField.isBlank ? roundQuota1(gBudget.otherPinnedSum + val) : roundQuota1(gBudget.otherPinnedSum + gField.val);
  const cAfter = cField.isBlank ? roundQuota1(cBudget.otherPinnedSum + val) : roundQuota1(cBudget.otherPinnedSum + cField.val);
  if (val > 100 || totalAfter > 100) {
    const overBy = roundQuota1(Math.max(val - 100, totalAfter - 100));
    return {
      valid: false,
      isBlank: false,
      val,
      ...budget,
      totalAfter,
      remainingAfter: 0,
      overBy,
      tone: 'is-over',
      text: lang === 'zh'
        ? '超出 ' + overBy + '%！总计 ' + totalAfter + '% / 100%（其他成员已占 ' + baseBudget.otherPinnedSum + '%，最多可设 ' + effectiveMaxAllowed + '%）'
        : 'Exceeds by ' + overBy + '%! Total ' + totalAfter + '% / 100% (others use ' + baseBudget.otherPinnedSum + '%, max ' + effectiveMaxAllowed + '%)',
    };
  }
  if (gField.isBlank && gAfter > 100) {
    const overBy = roundQuota1(gAfter - 100);
    return {
      valid: false,
      isBlank: false,
      val,
      ...budget,
      totalAfter: gAfter,
      remainingAfter: 0,
      overBy,
      tone: 'is-over',
      text: lang === 'zh'
        ? 'Gemini 池将超出 ' + overBy + '%（总计 ' + gAfter + '% / 100%，最多可设 ' + gBudget.maxAllowed + '%，或单独设置 Gemini 份额）'
        : 'Gemini pool would reach ' + gAfter + '% (+' + overBy + '%, max ' + gBudget.maxAllowed + '%)',
    };
  }
  if (cField.isBlank && cAfter > 100) {
    const overBy = roundQuota1(cAfter - 100);
    return {
      valid: false,
      isBlank: false,
      val,
      ...budget,
      totalAfter: cAfter,
      remainingAfter: 0,
      overBy,
      tone: 'is-over',
      text: lang === 'zh'
        ? 'Claude 池将超出 ' + overBy + '%（总计 ' + cAfter + '% / 100%，最多可设 ' + cBudget.maxAllowed + '%，或单独设置 Claude 份额）'
        : 'Claude pool would reach ' + cAfter + '% (+' + overBy + '%, max ' + cBudget.maxAllowed + '%)',
    };
  }
  const remainingAfter = roundQuota1(Math.max(0, effectiveMaxAllowed - val));
  if (remainingAfter === 0) {
    const tone = baseBudget.otherAutoCount > 0 ? 'is-warn' : 'is-full';
    const text = baseBudget.otherAutoCount > 0
      ? (lang === 'zh'
          ? '总计 ' + totalAfter + '% / 100% · 已达上限' + limNote + '（另有 ' + baseBudget.otherAutoCount + ' 位自动均分成员）'
          : 'Total ' + totalAfter + '% / 100% · full' + limNote + ' (' + baseBudget.otherAutoCount + ' auto-split)')
      : (lang === 'zh'
          ? '总计 ' + totalAfter + '% / 100% · 已分满' + limNote + '（上限 ' + effectiveMaxAllowed + '%）'
          : 'Total ' + totalAfter + '% / 100% · fully allocated' + limNote + ' (max ' + effectiveMaxAllowed + '%)');
    return { valid: true, isBlank: false, val, ...budget, totalAfter, remainingAfter, overBy: 0, tone, text };
  }
  const autoSuffix = baseBudget.otherAutoCount > 0
    ? (lang === 'zh'
        ? '（另 ' + baseBudget.otherAutoCount + ' 人均分，上限 ' + effectiveMaxAllowed + '%' + (limitingScope !== 'total' ? ' · ' + limMeta.zh : '') + '）'
        : ' (' + baseBudget.otherAutoCount + ' auto-split, max ' + effectiveMaxAllowed + '%)')
    : (lang === 'zh' ? '（上限 ' + effectiveMaxAllowed + '%' + (limitingScope !== 'total' ? ' · ' + limMeta.zh : '') + '）' : ' (max ' + effectiveMaxAllowed + '%)');
  return {
    valid: true,
    isBlank: false,
    val,
    ...budget,
    totalAfter,
    remainingAfter,
    overBy: 0,
    tone: '',
    text: lang === 'zh'
      ? '总计 ' + totalAfter + '% / 100% · 还可再调 +' + remainingAfter + '%' + autoSuffix
      : 'Total ' + totalAfter + '% / 100% · +' + remainingAfter + '% remaining' + autoSuffix,
  };
}

let batchQuotaOpen = false;
let batchQuotaScope = 'total';
let batchClearPoolOverrides = false;
let batchStashedPoolDrafts = null;
let batchQuotaDraftByScope = { total: {}, gemini: {}, thirdParty: {} };
let batchDraftBaselineSig = '';
let batchHistoryPeriod = 'previous';
let batchQuotaNoticeObj = null;
let batchRangeDragSnap = null;
let batchBarDragState = null;

function getBatchActiveMembers() {
  return (adminMembersCache || []).filter((m) => m && m.active);
}

function getSavedScopeRaw(m, scopeKey = batchQuotaScope) {
  const col = getScopeMeta(scopeKey).col;
  const v = m ? m[col] : null;
  return v !== null && v !== undefined ? String(v) : '';
}

function computeBatchBaselineSig(activeMembers) {
  return (activeMembers || [])
    .map((m) => [m.id, getSavedScopeRaw(m, 'total'), getSavedScopeRaw(m, 'gemini'), getSavedScopeRaw(m, 'thirdParty')].join(':'))
    .join('|');
}

function resetBatchQuotaEditor() {
  if (typeof endBatchBarDrag === 'function') endBatchBarDrag();
  batchQuotaOpen = false;
  batchClearPoolOverrides = false;
  batchStashedPoolDrafts = null;
  batchQuotaDraftByScope = { total: {}, gemini: {}, thirdParty: {} };
  batchDraftBaselineSig = '';
  batchQuotaNoticeObj = null;
  batchRangeDragSnap = null;
}

function setBatchNotice(zh, en) {
  batchQuotaNoticeObj = zh || en ? { zh: String(zh || ''), en: String(en || zh || '') } : null;
}

function getBatchNoticeText() {
  if (!batchQuotaNoticeObj) return '';
  return lang === 'zh' ? batchQuotaNoticeObj.zh : batchQuotaNoticeObj.en;
}

function resolveDefaultBatchHistoryPeriod() {
  if (adminQuotaHistory?.periods?.previous?.available) return 'previous';
  if (adminQuotaHistory?.periods?.current?.available) return 'current';
  return 'previous';
}

function getActiveBatchHistoryContext() {
  const periods = adminQuotaHistory?.periods || null;
  if (!periods) return { key: null, data: null };
  if (periods[batchHistoryPeriod]?.available) {
    return { key: batchHistoryPeriod, data: periods[batchHistoryPeriod] };
  }
  const defKey = adminQuotaHistory?.defaultPeriod;
  if (defKey && periods[defKey]?.available) {
    return { key: defKey, data: periods[defKey] };
  }
  if (periods.previous?.available) return { key: 'previous', data: periods.previous };
  if (periods.current?.available) return { key: 'current', data: periods.current };
  return { key: null, data: null };
}

function getBatchRawVal(m, scopeKey = batchQuotaScope) {
  const bucket = batchQuotaDraftByScope[scopeKey];
  if (bucket && Object.prototype.hasOwnProperty.call(bucket, m.id)) {
    return bucket[m.id];
  }
  return getSavedScopeRaw(m, scopeKey);
}

function setBatchRawVal(mid, val, scopeKey = batchQuotaScope) {
  if (!batchQuotaDraftByScope[scopeKey]) batchQuotaDraftByScope[scopeKey] = {};
  const nextStr = String(val ?? '');
  batchQuotaDraftByScope[scopeKey][mid] = nextStr;
  if (scopeKey !== 'total' && nextStr.trim() !== '') {
    batchClearPoolOverrides = false;
    batchStashedPoolDrafts = null;
  }
}

function draftEffectiveScopePin(m, scopeKey) {
  if (!m) return null;
  if (scopeKey === 'gemini' || scopeKey === 'thirdParty') {
    const ov = parseQuotaValOrNull(getBatchRawVal(m, scopeKey));
    return ov !== null ? ov : parseQuotaValOrNull(getBatchRawVal(m, 'total'));
  }
  return parseQuotaValOrNull(getBatchRawVal(m, 'total'));
}

function getBatchNumericVal(m, scopeKey = batchQuotaScope) {
  const raw = getBatchRawVal(m, scopeKey);
  const tStr = String(raw ?? '').trim();
  if (tStr === '') {
    if (scopeKey !== 'total') {
      const inh = parseQuotaValOrNull(getBatchRawVal(m, 'total'));
      return inh !== null ? inh : 0;
    }
    return 0;
  }
  const n = Number(tStr);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, roundQuota1(n))) : 0;
}

function initAllBatchDrafts() {
  const active = getBatchActiveMembers();
  batchQuotaDraftByScope = { total: {}, gemini: {}, thirdParty: {} };
  batchClearPoolOverrides = false;
  batchStashedPoolDrafts = null;
  batchRangeDragSnap = null;
  batchQuotaNoticeObj = null;
  batchHistoryPeriod = resolveDefaultBatchHistoryPeriod();
  for (const m of active) {
    batchQuotaDraftByScope.total[m.id] = getSavedScopeRaw(m, 'total');
    batchQuotaDraftByScope.gemini[m.id] = getSavedScopeRaw(m, 'gemini');
    batchQuotaDraftByScope.thirdParty[m.id] = getSavedScopeRaw(m, 'thirdParty');
  }
  batchDraftBaselineSig = computeBatchBaselineSig(active);
}

function anyDraftHasPoolOverride(activeMembers) {
  return (activeMembers || []).some(
    (m) =>
      parseQuotaValOrNull(getBatchRawVal(m, 'gemini')) !== null ||
      parseQuotaValOrNull(getBatchRawVal(m, 'thirdParty')) !== null,
  );
}

function setBatchClearOverridesState(nextChecked, activeMembers = getBatchActiveMembers()) {
  if (nextChecked) {
    if (!batchClearPoolOverrides) {
      const gemCopy = {};
      const tpCopy = {};
      let hasDraftValues = false;
      for (const m of activeMembers) {
        const gRaw = getBatchRawVal(m, 'gemini');
        const cRaw = getBatchRawVal(m, 'thirdParty');
        gemCopy[m.id] = gRaw;
        tpCopy[m.id] = cRaw;
        if (String(gRaw).trim() !== '' || String(cRaw).trim() !== '') hasDraftValues = true;
      }
      if (!hasDraftValues) {
        for (const m of activeMembers) {
          gemCopy[m.id] = getSavedScopeRaw(m, 'gemini');
          tpCopy[m.id] = getSavedScopeRaw(m, 'thirdParty');
        }
      }
      batchStashedPoolDrafts = { gemini: gemCopy, thirdParty: tpCopy };
    }
    for (const m of activeMembers) {
      batchQuotaDraftByScope.gemini[m.id] = '';
      batchQuotaDraftByScope.thirdParty[m.id] = '';
    }
    batchClearPoolOverrides = true;
  } else {
    batchClearPoolOverrides = false;
    for (const m of activeMembers) {
      batchQuotaDraftByScope.gemini[m.id] =
        batchStashedPoolDrafts?.gemini && Object.prototype.hasOwnProperty.call(batchStashedPoolDrafts.gemini, m.id)
          ? batchStashedPoolDrafts.gemini[m.id]
          : getSavedScopeRaw(m, 'gemini');
      batchQuotaDraftByScope.thirdParty[m.id] =
        batchStashedPoolDrafts?.thirdParty && Object.prototype.hasOwnProperty.call(batchStashedPoolDrafts.thirdParty, m.id)
          ? batchStashedPoolDrafts.thirdParty[m.id]
          : getSavedScopeRaw(m, 'thirdParty');
    }
    batchStashedPoolDrafts = null;
  }
}

function anyDraftHasPoolOverride(activeMembers) {
  if (batchClearPoolOverrides) return false;
  return (activeMembers || []).some(
    (m) =>
      parseQuotaValOrNull(getBatchRawVal(m, 'gemini')) !== null ||
      parseQuotaValOrNull(getBatchRawVal(m, 'thirdParty')) !== null,
  );
}

function distributeQuotaBudget(targets, baseById, budgetPct) {
  const totalUnits = Math.max(0, Math.round(budgetPct * 10));
  const out = {};
  const positives = targets.filter((m) => (baseById[m.id] || 0) > 0);
  if (positives.length === 0 || totalUnits === 0) {
    for (const m of targets) out[m.id] = 0;
    return out;
  }
  const baseSum = positives.reduce((acc, m) => acc + (baseById[m.id] || 0), 0);
  const parts = positives.map((m) => {
    const exact = ((baseById[m.id] || 0) / baseSum) * totalUnits;
    const fl = Math.floor(exact);
    return { id: m.id, fl, frac: exact - fl };
  });
  let used = parts.reduce((acc, p) => acc + p.fl, 0);
  let rem = totalUnits - used;
  const order = parts.slice().sort((a, b) => b.frac - a.frac);
  for (let i = 0; i < order.length && rem > 0; i++) {
    order[i].fl += 1;
    rem -= 1;
  }
  for (const m of targets) out[m.id] = 0;
  for (const p of parts) out[p.id] = roundQuota1(p.fl / 10);
  return out;
}

function syncBatchDomInputs(active) {
  const box = document.getElementById('adminQuotaSummaryBar');
  if (!box) return;
  for (const m of active) {
    const raw = getBatchRawVal(m, batchQuotaScope);
    const inp = box.querySelector('input[data-batch-qid="' + m.id + '"]');
    if (inp && document.activeElement !== inp) inp.value = String(raw ?? '');
    const numVal = getBatchNumericVal(m, batchQuotaScope);
    const rng = box.querySelector('input[data-batch-range="' + m.id + '"]');
    if (rng) {
      if (document.activeElement !== rng) rng.value = String(numVal);
      rng.style.setProperty('--q-pct', Math.max(0, Math.min(100, numVal)) + '%');
    }
  }
  const clearChk = box.querySelector('#batchClearOverridesChk');
  if (clearChk) clearChk.checked = batchClearPoolOverrides;
}

function evaluateBatchQuotaDraft(activeMembers) {
  let pinnedTotal = 0;
  let autoCount = 0;
  let hasInvalid = false;
  let invalidScope = null;
  const segs = [];
  const items = [];
  const simulated = [];
  for (const m of activeMembers) {
    const tField = parseDraftNumberField(getBatchRawVal(m, 'total'));
    const gField = parseDraftNumberField(getBatchRawVal(m, 'gemini'));
    const cField = parseDraftNumberField(getBatchRawVal(m, 'thirdParty'));
    const scopeFieldMap = { total: tField, gemini: gField, thirdParty: cField };
    if (!tField.valid) { hasInvalid = true; if (!invalidScope) invalidScope = 'total'; }
    if (!gField.valid) { hasInvalid = true; if (!invalidScope) invalidScope = 'gemini'; }
    if (!cField.valid) { hasInvalid = true; if (!invalidScope) invalidScope = 'thirdParty'; }

    const nextRow = {
      ...m,
      quota_pct: tField.valid ? tField.val : m.quota_pct,
      quota_pct_gemini: gField.valid ? gField.val : m.quota_pct_gemini,
      quota_pct_3p: cField.valid ? cField.val : m.quota_pct_3p,
    };
    const curField = scopeFieldMap[batchQuotaScope] || tField;
    if (!curField.valid) {
      items.push({ id: m.id, val: null, effectiveVal: 0, valid: false });
      simulated.push(nextRow);
      continue;
    }
    if (curField.isBlank) {
      const effVal = memberEffectiveScopePin(nextRow, batchQuotaScope);
      if (effVal !== null) {
        pinnedTotal = roundQuota1(pinnedTotal + effVal);
        if (effVal > 0) segs.push({ id: m.id, name: m.name, color: m.color || 'var(--primary)', pct: effVal });
      } else {
        autoCount += 1;
      }
      items.push({ id: m.id, val: null, effectiveVal: effVal ?? 0, valid: true });
      simulated.push(nextRow);
      continue;
    }
    const val = curField.val;
    pinnedTotal = roundQuota1(pinnedTotal + val);
    if (val > 0) segs.push({ id: m.id, name: m.name, color: m.color || 'var(--primary)', pct: val });
    items.push({ id: m.id, val, effectiveVal: val, valid: true });
    simulated.push(nextRow);
  }
  // Mirror PUT /api/admin/members/quotas: validate all 3 scopes (total, gemini, thirdParty).
  let crossOverScope = null;
  let crossOverTotal = 0;
  if (!hasInvalid) {
    for (const sc of ADMIN_QUOTA_SCOPES) {
      const scSum = sumScopePinned(simulated, sc.key);
      if (scSum > 100) {
        crossOverScope = sc.key;
        crossOverTotal = scSum;
        break;
      }
    }
  }
  const allShadowedInTotal =
    batchQuotaScope === 'total' &&
    activeMembers.length > 0 &&
    simulated.every((r) => parseQuotaValOrNull(r.quota_pct_gemini) !== null && parseQuotaValOrNull(r.quota_pct_3p) !== null);
  return {
    pinnedTotal,
    autoCount,
    hasInvalid,
    invalidScope,
    isOver: pinnedTotal > 100 || crossOverScope !== null,
    crossOverScope,
    crossOverTotal,
    allShadowedInTotal,
    segs,
    items,
    simulated,
  };
}

function updateBatchQuotaVisuals() {
  const box = document.getElementById('adminQuotaSummaryBar');
  if (!box || !batchQuotaOpen) return;
  const active = getBatchActiveMembers();
  const st = evaluateBatchQuotaDraft(active);
  const rem = roundQuota1(Math.max(0, 100 - st.pinnedTotal));
  const overBy = roundQuota1(Math.max(0, st.pinnedTotal - 100));
  const scale = st.pinnedTotal > 100 ? 100 / st.pinnedTotal : 1;
  box.classList.toggle('is-over', st.isOver || st.hasInvalid);
  const statEl = box.querySelector('[data-qbar-stat]');
  if (statEl) {
    statEl.className = 'quota-budget-pill mono ' + (st.isOver || st.hasInvalid ? 'is-over' : rem === 0 ? 'is-full' : '');
    if (st.hasInvalid) {
      statEl.textContent = lang === 'zh' ? '无效数值 (0–100)' : 'Invalid (0–100)';
    } else if (st.pinnedTotal > 100) {
      statEl.textContent = lang === 'zh' ? st.pinnedTotal + '% / 100% · 超出 +' + overBy + '%' : st.pinnedTotal + '% / 100% · +' + overBy + '%';
    } else if (st.crossOverScope) {
      const cm = getScopeMeta(st.crossOverScope);
      const cOver = roundQuota1(st.crossOverTotal - 100);
      statEl.textContent = (lang === 'zh' ? cm.zh + ' ' : cm.en + ' ') + st.crossOverTotal + '% · +' + cOver + '%';
    } else if (rem === 0) {
      statEl.textContent = lang === 'zh' ? '已分配 100% · 剩余 0%' : '100% allocated';
    } else {
      statEl.textContent = lang === 'zh' ? '已分配 ' + st.pinnedTotal + '% · 剩余 ' + rem + '%' : st.pinnedTotal + '% · ' + rem + '% left';
    }
  }
  let lastNonZeroIdx = -1;
  for (let i = 0; i < active.length; i++) {
    const it = st.items[i];
    if (it && it.valid && it.effectiveVal > 0) lastNonZeroIdx = i;
  }
  let cum = 0;
  const showHandles = !st.hasInvalid && st.pinnedTotal <= 100;
  for (let i = 0; i < active.length; i++) {
    const m = active[i];
    const it = st.items[i];
    const val = it && it.valid ? it.effectiveVal : 0;
    const segEl = box.querySelector('[data-qbar-seg="' + m.id + '"]');
    if (segEl) {
      const w = val > 0 ? roundQuota1(val * scale) : 0;
      segEl.style.width = w + '%';
      segEl.classList.toggle('is-last-seg', i === lastNonZeroIdx);
      segEl.title = m.name + ' ' + val + '%';
    }
    cum = roundQuota1(cum + val);
    const handleEl = box.querySelector('[data-qbar-handle="' + i + '"]');
    if (handleEl) {
      const isTail = i === active.length - 1;
      const visible = showHandles && (!isTail || st.pinnedTotal < 100);
      handleEl.style.display = visible ? 'flex' : 'none';
      handleEl.style.setProperty('--h-pct', Math.max(0, Math.min(100, cum)) + '%');
      const nextM = active[i + 1];
      const nextIt = st.items[i + 1];
      const nextVal = nextIt && nextIt.valid ? nextIt.effectiveVal : 0;
      const tipEl = handleEl.querySelector('.quota-bar-tip');
      if (tipEl) {
        tipEl.textContent = nextM
          ? m.name + ' ' + val + '% · ' + nextM.name + ' ' + nextVal + '%'
          : m.name + ' ' + val + '%';
      }
      handleEl.title = nextM
        ? (lang === 'zh' ? '拖动调整 ' + m.name + ' 与 ' + nextM.name + ' 的份额' : 'Drag to adjust ' + m.name + ' / ' + nextM.name)
        : (lang === 'zh' ? '拖动调整 ' + m.name + ' 占比' : 'Drag to adjust ' + m.name);
    }
    const rng = box.querySelector('input[data-batch-range="' + m.id + '"]');
    if (rng) {
      if (document.activeElement !== rng) rng.value = String(val);
      rng.style.setProperty('--q-pct', Math.max(0, Math.min(100, val)) + '%');
    }
  }
  const errEl = box.querySelector('[data-batch-err]');
  if (errEl) {
    if (st.hasInvalid) {
      errEl.style.color = 'var(--danger)';
      const invMeta = st.invalidScope && st.invalidScope !== batchQuotaScope ? getScopeMeta(st.invalidScope) : null;
      errEl.textContent = invMeta
        ? (lang === 'zh' ? invMeta.fullZh + '存在无效数值（须为 0–100）' : invMeta.fullEn + ' has an invalid number (0–100)')
        : (lang === 'zh' ? '配额须为 0–100 之间的数字' : 'Quotas must be 0–100');
    } else if (st.pinnedTotal > 100) {
      errEl.style.color = 'var(--danger)';
      const scMeta = getScopeMeta(batchQuotaScope);
      errEl.textContent = lang === 'zh'
        ? scMeta.fullZh + '超出 100%（多出 ' + overBy + '%），请调低后再保存'
        : scMeta.fullEn + ' exceeds 100% by ' + overBy + '%';
    } else if (st.crossOverScope) {
      errEl.style.color = 'var(--danger)';
      const cm = getScopeMeta(st.crossOverScope);
      const cOver = roundQuota1(st.crossOverTotal - 100);
      errEl.textContent = lang === 'zh'
        ? cm.fullZh + '总计 ' + st.crossOverTotal + '%（超出 +' + cOver + '%），请勾选「清空独立池覆盖」或切到 ' + cm.zh + ' 标签调整'
        : cm.fullEn + ' reaches ' + st.crossOverTotal + '% (+' + cOver + '%): clear pool overrides or switch to ' + cm.en;
    } else if (getBatchNoticeText()) {
      errEl.style.color = 'var(--good)';
      errEl.textContent = getBatchNoticeText();
    } else if (st.allShadowedInTotal) {
      errEl.style.color = 'var(--warn)';
      errEl.textContent = lang === 'zh'
        ? '提示：所有成员均设置了双池独立份额，仅改默认份额不影响订阅双池（可切到 Gemini/Claude 调整或勾选清空覆盖）'
        : 'Note: all members have per-pool overrides; edit Gemini/Claude tabs or check clear overrides';
    } else {
      errEl.style.color = 'var(--muted)';
      errEl.textContent = '';
    }
    errEl.style.display = errEl.textContent ? 'block' : 'none';
  }
  const footEl = box.querySelector('[data-batch-foot]');
  if (footEl) {
    const hasChk = Boolean(footEl.querySelector('#batchClearOverridesChk'));
    footEl.style.display = (errEl?.textContent || hasChk) ? 'flex' : 'none';
  }
  for (const it of st.items) {
    const inp = box.querySelector('input[data-batch-qid="' + it.id + '"]');
    const bad = !it.valid || st.isOver;
    if (inp) {
      inp.classList.toggle('is-invalid', bad);
      inp.closest('.quota-batch-inp-wrap')?.classList.toggle('is-invalid', bad);
    }
  }
  const saveBtn = document.getElementById('saveBatchQuotaBtn');
  if (saveBtn) saveBtn.disabled = st.hasInvalid || st.isOver;
}

function renderScopeTabsHtml(activeScope, dataAttr) {
  return '<span class="quota-scope-tabs" role="tablist">' +
    ADMIN_QUOTA_SCOPES.map((sc) =>
      '<button type="button" class="quota-scope-tab' + (sc.key === activeScope ? ' is-active' : '') + '" ' +
      dataAttr + '="' + sc.key + '">' + esc(lang === 'zh' ? sc.zh : sc.en) + '</button>',
    ).join('') +
  '</span>';
}

function renderAdminQuotaSummaryBar(previewId, previewRaw) {
  const box = document.getElementById('adminQuotaSummaryBar');
  if (!box) return;
  const active = getBatchActiveMembers();
  if (!active.length && (previewRaw === undefined || String(previewRaw).trim() === '')) {
    batchQuotaOpen = false;
    box.classList.remove('is-batch');
    box.style.display = 'none';
    return;
  }
  if (active.length < 2) batchQuotaOpen = false;
  const hasPoolOv = anyActiveHasPoolOverride(active);
  box.classList.toggle('is-batch', batchQuotaOpen);

  if (batchQuotaOpen) {
    const histCtx = getActiveBatchHistoryContext();
    const scopeHist = histCtx.data
      ? (batchQuotaScope === 'total' ? histCtx.data.total : (histCtx.data.pools?.[batchQuotaScope] || null))
      : null;
    const hasPrevPeriod = Boolean(adminQuotaHistory?.periods?.previous?.available);
    const hasCurPeriod = Boolean(adminQuotaHistory?.periods?.current?.available);
    const hasBothPeriods = hasPrevPeriod && hasCurPeriod;
    const showClearOvChk = hasPoolOv || anyDraftHasPoolOverride(active) || batchClearPoolOverrides;

    const segsHtml = active.map((m) =>
      '<div class="quota-budget-seg" data-qbar-seg="' + esc(m.id) + '" style="width:0%;background:' + esc(m.color || 'var(--primary)') + '"></div>',
    ).join('');
    const handlesHtml = active.map((m, idx) =>
      '<button type="button" class="quota-bar-handle" data-qbar-handle="' + idx + '" aria-label="' + esc(m.name) + '"><span class="quota-bar-tip mono"></span><span class="quota-bar-handle-grip"></span></button>',
    ).join('');
    const rowsHtml = active.map((m) => {
      const val = getBatchRawVal(m, batchQuotaScope);
      const numVal = getBatchNumericVal(m, batchQuotaScope);
      const col = m.color || 'var(--primary)';
      let ovBadge = '';
      if (batchQuotaScope === 'total') {
        const gV = parseQuotaValOrNull(getBatchRawVal(m, 'gemini'));
        const cV = parseQuotaValOrNull(getBatchRawVal(m, 'thirdParty'));
        const parts = [];
        if (gV !== null) parts.push('G ' + gV + '%');
        if (cV !== null) parts.push('C ' + cV + '%');
        if (parts.length) {
          ovBadge = '<span class="quota-batch-override-tag mono">' + esc(parts.join(' · ')) + '</span>';
        }
      }
      let histBadge = '';
      if (scopeHist && scopeHist.available && scopeHist.byMember && scopeHist.byMember[m.id]) {
        const mh = scopeHist.byMember[m.id];
        if (mh.neutral) {
          const newTip = lang === 'zh'
            ? '该周期结束后新加入成员，反向分配时按中性均分基准参与'
            : 'Joined after this cycle — participates at neutral equal baseline';
          histBadge = '<span class="quota-batch-hist-tag mono" title="' + esc(newTip) + '">' + esc(lang === 'zh' ? '新加入' : 'New') + '</span>';
        } else {
          const isRelHist = Boolean(scopeHist.isRelativeOnly);
          const usedVal = roundQuota1((Number(mh.poolUsedPct) || 0) / Math.max(1, Number(scopeHist.segmentCount) || 1));
          const shareVal = roundQuota1(Number(mh.usageSharePct) || 0);
          const badgeNum = isRelHist ? shareVal : usedVal;
          const pPrefix = histCtx.key === 'previous'
            ? (lang === 'zh' ? (isRelHist ? '上周占 ' : '上周用 ') : (isRelHist ? 'Last sh ' : 'Last '))
            : (lang === 'zh' ? (isRelHist ? '本周占 ' : '本周用 ') : (isRelHist ? 'Now sh ' : 'Now '));
          const histTip = isRelHist
            ? (lang === 'zh'
                ? (histCtx.key === 'previous' ? '上周' : '本周') + '组内用量占比 ' + shareVal + '%（估算占池 ' + usedVal + '% · 参考 $' + Number(mh.usd || 0).toFixed(2) + '）'
                : (histCtx.key === 'previous' ? 'Last week' : 'Current week') + ' group share ' + shareVal + '% (est. pool ' + usedVal + '% · $' + Number(mh.usd || 0).toFixed(2) + ')')
            : (lang === 'zh'
                ? (histCtx.key === 'previous' ? '上周期' : '本周期') + '消耗共享池 ' + usedVal + '%（组内占比 ' + shareVal + '% · 参考 $' + Number(mh.usd || 0).toFixed(2) + '）'
                : (histCtx.key === 'previous' ? 'Last cycle' : 'Current cycle') + ' pool used ' + usedVal + '% (' + shareVal + '% share · $' + Number(mh.usd || 0).toFixed(2) + ')');
          histBadge = '<span class="quota-batch-hist-tag mono" title="' + esc(histTip) + '">' + esc(pPrefix + badgeNum + '%') + '</span>';
        }
      }
      const ph = batchQuotaScope === 'total'
        ? (lang === 'zh' ? '均分' : 'auto')
        : (parseQuotaValOrNull(getBatchRawVal(m, 'total')) !== null
            ? (lang === 'zh' ? '同默认' : 'inherit')
            : (lang === 'zh' ? '均分' : 'auto'));
      return '<div class="quota-batch-row">' +
        '<span class="quota-batch-name">' +
          '<span class="quota-batch-name-top"><span class="dot" style="width:7px;height:7px;background:' + esc(col) + '"></span><span class="quota-batch-mname">' + esc(m.name) + '</span>' + histBadge + '</span>' +
          (ovBadge ? '<span class="quota-batch-name-sub">' + ovBadge + '</span>' : '') +
        '</span>' +
        '<input class="quota-batch-range" type="range" min="0" max="100" step="1" data-batch-range="' + esc(m.id) + '" value="' + numVal + '" style="--q-color:' + esc(col) + ';--q-pct:' + numVal + '%" aria-label="' + esc(m.name) + '" />' +
        '<span class="quota-batch-inp-wrap"><input class="mono" type="number" min="0" max="100" step="0.5" data-batch-qid="' + esc(m.id) + '" placeholder="' + esc(ph) + '" value="' + esc(String(val ?? '')) + '" /><span class="quota-batch-unit mono">%</span></span>' +
      '</div>';
    }).join('');
    const eqSvg = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2.5 5.5H13.5M2.5 10.5H13.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
    const histSvg = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 5.2H11.8M9.3 2.7L11.8 5.2L9.3 7.7M13 10.8H4.2M6.7 8.3L4.2 10.8L6.7 13.3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const histBtnTip = histCtx.data
      ? (lang === 'zh'
          ? '按' + (histCtx.key === 'previous' ? (histCtx.data.kind === 'snapshot' ? '上周期重置前快照' : '上周历史用量') : '本周当前用量') + '多退少补反向分配（单人保底 5%，0% 成员保持 0%）'
          : 'Rebalance inversely from ' + (histCtx.key === 'previous' ? 'last cycle' : 'current cycle') + ' usage (5% floor, 0% members kept at 0%)')
      : (lang === 'zh' ? '暂无历史周用量，点击将按均分基准填入' : 'No weekly usage history yet — fills equal baseline');
    const histPeriodToggleHtml = hasBothPeriods
      ? '<span class="quota-scope-tabs quota-hist-tabs" role="tablist" aria-label="' + esc(lang === 'zh' ? '历史参考周期' : 'History reference cycle') + '">' +
          '<button type="button" class="quota-scope-tab' + (histCtx.key === 'previous' ? ' is-active' : '') + '" data-hist-period="previous">' + esc(lang === 'zh' ? '上周期' : 'Last') + '</button>' +
          '<button type="button" class="quota-scope-tab' + (histCtx.key === 'current' ? ' is-active' : '') + '" data-hist-period="current">' + esc(lang === 'zh' ? '本周' : 'Now') + '</button>' +
        '</span>'
      : '';
    const clearOvHtml = batchQuotaScope === 'total' && showClearOvChk
      ? '<label class="quota-batch-clear-chk"><input type="checkbox" id="batchClearOverridesChk"' + (batchClearPoolOverrides ? ' checked' : '') + ' /><span>' + esc(lang === 'zh' ? '同时清空独立池覆盖' : 'Clear pool overrides') + '</span></label>'
      : '';
    const jumpSnapBtnHtml = Array.isArray(adminQuotaHistory?.episodes) && adminQuotaHistory.episodes.length > 0
      ? '<button type="button" class="quota-fill-btn" id="jumpSnapshotsTabBtn">' + esc(lang === 'zh' ? '查看周快照' : 'View snapshots') + '</button>'
      : '';
    box.style.display = 'flex';
    box.innerHTML =
      '<div class="quota-budget-head">' +
        '<span class="quota-budget-title-wrap"><span class="quota-budget-title">' + esc(lang === 'zh' ? '批量调整配额' : 'Batch edit quotas') + '</span>' + renderScopeTabsHtml(batchQuotaScope, 'data-batch-scope') + '</span>' +
        '<span class="quota-budget-head-right">' + jumpSnapBtnHtml + '<span class="quota-budget-pill mono" data-qbar-stat></span></span>' +
      '</div>' +
      '<div class="quota-bar-wrap" data-qbar-wrap>' +
        '<div class="quota-budget-track is-interactive" data-qbar-track>' + segsHtml + '</div>' +
        '<div class="quota-bar-handles" data-qbar-handles>' + handlesHtml + '</div>' +
      '</div>' +
      '<div class="quota-batch-panel">' +
        '<div class="quota-batch-grid">' + rowsHtml + '</div>' +
        '<div class="quota-batch-actions">' +
          '<div class="quota-batch-actions-left">' +
            '<button type="button" class="btn btn-sm quota-equal-btn" id="equalBatchQuotaBtn">' + eqSvg + '<span>' + esc(lang === 'zh' ? '一键均分' : 'Split evenly') + '</span></button>' +
            '<button type="button" class="btn btn-sm quota-history-btn" id="historyBatchQuotaBtn" title="' + esc(histBtnTip) + '">' + histSvg + '<span>' + esc(lang === 'zh' ? '根据历史使用分配比例' : 'Allocate by usage history') + '</span></button>' +
            histPeriodToggleHtml +
          '</div>' +
          '<div class="quota-batch-actions-right">' +
            '<button type="button" class="btn btn-sm" id="cancelBatchQuotaBtn">' + esc(t('cancel')) + '</button>' +
            '<button type="button" class="btn btn-sm btn-primary" id="saveBatchQuotaBtn">' + esc(lang === 'zh' ? '保存全部' : 'Save all') + '</button>' +
          '</div>' +
        '</div>' +
        '<div class="quota-batch-foot" data-batch-foot style="display:none">' +
          '<div class="quota-batch-notice" data-batch-err style="display:none"></div>' +
          clearOvHtml +
        '</div>' +
      '</div>';
    updateBatchQuotaVisuals();
    return;
  }

  const viewScope = hasPoolOv ? batchQuotaScope : 'total';
  const segs = [];
  let pinnedTotal = 0;
  let autoCount = 0;
  for (const m of active) {
    let sim = m;
    if (previewId && m.id === previewId && previewRaw !== undefined) {
      if (previewRaw && typeof previewRaw === 'object') {
        sim = { ...m, quota_pct: previewRaw.quotaPct, quota_pct_gemini: previewRaw.quotaPctGemini, quota_pct_3p: previewRaw.quotaPct3p };
      } else {
        const tStr = String(previewRaw).trim();
        const pv = tStr === '' ? null : (Number.isFinite(Number(tStr)) && Number(tStr) >= 0 ? roundQuota1(Number(tStr)) : m.quota_pct);
        sim = { ...m, quota_pct: pv };
      }
    }
    const q = memberEffectiveScopePin(sim, viewScope);
    if (q !== null && q >= 0) {
      pinnedTotal = roundQuota1(pinnedTotal + q);
      if (q > 0) segs.push({ name: m.name, color: m.color || 'var(--primary)', pct: q });
    } else {
      autoCount += 1;
    }
  }
  if (previewId === '__new__' && previewRaw !== undefined) {
    const tStr = String(previewRaw).trim();
    const nv = Number(tStr);
    if (tStr !== '' && Number.isFinite(nv) && nv > 0) {
      const cleanNv = roundQuota1(nv);
      pinnedTotal = roundQuota1(pinnedTotal + cleanNv);
      const col = document.getElementById('newMemberColor')?.value || '#f54e00';
      const nm = document.getElementById('newMemberName')?.value.trim() || (lang === 'zh' ? '新成员' : 'New');
      segs.push({ name: nm, color: col, pct: cleanNv });
    }
  }
  const isOver = pinnedTotal > 100;
  const rem = roundQuota1(Math.max(0, 100 - pinnedTotal));
  const overBy = roundQuota1(Math.max(0, pinnedTotal - 100));
  const scale = isOver ? 100 / pinnedTotal : 1;
  box.style.display = 'flex';
  box.classList.toggle('is-over', isOver);
  const statCls = isOver ? 'is-over' : rem === 0 ? 'is-full' : '';
  const statTxt = isOver
    ? (lang === 'zh' ? '总计 ' + pinnedTotal + '% / 100% · 超出 +' + overBy + '%' : 'Total ' + pinnedTotal + '% / 100% · over +' + overBy + '%')
    : rem === 0
      ? (lang === 'zh' ? '已分配 100% / 100% · 剩余可调 0%' : 'Allocated 100% / 100% · 0% left')
      : (lang === 'zh' ? '已指定 ' + pinnedTotal + '% / 100% · 剩余可调 ' + rem + '%' : pinnedTotal + '% / 100% pinned · ' + rem + '% available');
  const barsHtml = segs.map((s) =>
    '<div class="quota-budget-seg" style="width:' + Math.max(1, roundQuota1(s.pct * scale)) + '%;background:' + esc(s.color) + '" title="' + esc(s.name + ' ' + s.pct + '%') + '"></div>',
  ).join('');
  const legendItems = segs.map((s) =>
    '<span class="quota-budget-item mono"><span class="dot" style="width:6px;height:6px;background:' + esc(s.color) + '"></span>' + esc(s.name) + ' ' + s.pct + '%</span>',
  );
  if (rem > 0) {
    legendItems.push(
      '<span class="quota-budget-item mono" style="color:var(--body)">' +
        '<span class="dot" style="width:6px;height:6px;background:var(--hairline-strong)"></span>' +
        esc(autoCount > 0
          ? (lang === 'zh' ? '剩余 ' + rem + '%（' + autoCount + ' 人均分）' : rem + '% left (' + autoCount + ' auto)')
          : (lang === 'zh' ? '剩余可调 ' + rem + '%' : rem + '% available')) +
      '</span>',
    );
  }
  const batchBtnHtml = active.length >= 2
    ? '<button type="button" class="quota-fill-btn" id="openBatchQuotaBtn">' + esc(lang === 'zh' ? '批量调整' : 'Batch edit') + '</button>'
    : '';
  const viewTabsHtml = hasPoolOv ? renderScopeTabsHtml(viewScope, 'data-view-scope') : '';
  box.innerHTML =
    '<div class="quota-budget-head">' +
      '<span class="quota-budget-title-wrap"><span class="quota-budget-title">' + esc(lang === 'zh' ? '家庭组配额余量' : 'Family quota budget') + '</span>' + viewTabsHtml + '</span>' +
      '<span class="quota-budget-head-right"><span class="quota-budget-stat mono ' + statCls + '">' + esc(statTxt) + '</span>' + batchBtnHtml + '</span>' +
    '</div>' +
    '<div class="quota-budget-track">' + barsHtml + '</div>' +
    (legendItems.length ? '<div class="quota-budget-legend">' + legendItems.join('') + '</div>' : '');
}

function captureBatchRangeSnap(mid) {
  const active = getBatchActiveMembers();
  const baseById = {};
  const rawById = {};
  for (const m of active) {
    baseById[m.id] = getBatchNumericVal(m);
    rawById[m.id] = getBatchRawVal(m);
  }
  batchRangeDragSnap = { activeId: mid, baseById, rawById };
}

function applyBatchRangeValue(mid, nextVal) {
  const active = getBatchActiveMembers();
  if (!batchRangeDragSnap || batchRangeDragSnap.activeId !== mid) {
    captureBatchRangeSnap(mid);
  }
  const v = Math.max(0, Math.min(100, roundQuota1(nextVal)));
  const others = active.filter((m) => m.id !== mid);
  const baseById = batchRangeDragSnap.baseById;
  const rawById = batchRangeDragSnap.rawById;
  const otherBaseSum = roundQuota1(others.reduce((acc, m) => acc + (baseById[m.id] || 0), 0));
  setBatchNotice('', '');
  setBatchRawVal(mid, String(v), batchQuotaScope);
  if (v + otherBaseSum <= 100) {
    for (const m of others) {
      setBatchRawVal(m.id, String(rawById[m.id] ?? ''), batchQuotaScope);
    }
  } else {
    const budget = roundQuota1(Math.max(0, 100 - v));
    const rebalanced = distributeQuotaBudget(others, baseById, budget);
    for (const m of others) {
      const rVal = rebalanced[m.id] || 0;
      const keepBlank =
        String(rawById[m.id] ?? '').trim() === '' &&
        rVal === 0 &&
        (batchQuotaScope === 'total' || (parseQuotaValOrNull(getBatchRawVal(m, 'total')) ?? 0) === 0);
      setBatchRawVal(m.id, keepBlank ? '' : String(rVal), batchQuotaScope);
    }
  }
  syncBatchDomInputs(active);
  updateBatchQuotaVisuals();
}

function applyBatchBarPosition(handleIdx, targetPct, baseCum) {
  const active = getBatchActiveMembers();
  if (!active.length || handleIdx < 0 || handleIdx >= active.length) return;
  const p = Math.max(0, Math.min(100, Math.round(targetPct)));
  const cum = baseCum.slice();
  cum[handleIdx] = p;
  for (let j = handleIdx - 1; j >= 0; j--) {
    if (cum[j] > p) cum[j] = p;
  }
  for (let j = handleIdx + 1; j < cum.length; j++) {
    if (cum[j] < p) cum[j] = p;
  }
  setBatchNotice('', '');
  let prev = 0;
  for (let i = 0; i < active.length; i++) {
    const val = roundQuota1(Math.max(0, cum[i] - prev));
    setBatchRawVal(active[i].id, String(val), batchQuotaScope);
    prev = cum[i];
  }
  syncBatchDomInputs(active);
  updateBatchQuotaVisuals();
}

const adminQuotaBarEl = document.getElementById('adminQuotaSummaryBar');

adminQuotaBarEl?.addEventListener('pointerdown', (e) => {
  const rng = e.target.closest('input[data-batch-range]');
  if (rng) {
    const mid = rng.getAttribute('data-batch-range');
    if (mid) captureBatchRangeSnap(mid);
    return;
  }
  const handle = e.target.closest('button[data-qbar-handle]');
  if (!handle) return;
  const idx = Number(handle.getAttribute('data-qbar-handle'));
  const wrap = adminQuotaBarEl.querySelector('[data-qbar-wrap]');
  const track = adminQuotaBarEl.querySelector('[data-qbar-track]');
  const active = getBatchActiveMembers();
  if (!Number.isInteger(idx) || !track || active.length < 2) return;
  e.preventDefault();
  const baseCum = [];
  let run = 0;
  for (const m of active) {
    run = roundQuota1(run + getBatchNumericVal(m));
    baseCum.push(Math.min(100, run));
  }
  batchBarDragState = {
    idx,
    pointerId: e.pointerId,
    handle,
    wrap,
    track,
    baseCum,
  };
  wrap?.classList.add('is-dragging');
  handle.classList.add('is-active');
  try { handle.setPointerCapture(e.pointerId); } catch {}
});

window.addEventListener('pointermove', (e) => {
  if (!batchBarDragState || e.pointerId !== batchBarDragState.pointerId) return;
  const rect = batchBarDragState.track.getBoundingClientRect();
  if (!rect.width) return;
  const pct = ((e.clientX - rect.left) / rect.width) * 100;
  applyBatchBarPosition(batchBarDragState.idx, pct, batchBarDragState.baseCum);
});

function endBatchBarDrag(e) {
  if (!batchBarDragState) return;
  if (e && e.pointerId !== undefined && e.pointerId !== batchBarDragState.pointerId) return;
  batchBarDragState.wrap?.classList.remove('is-dragging');
  batchBarDragState.handle?.classList.remove('is-active');
  try { batchBarDragState.handle?.releasePointerCapture(batchBarDragState.pointerId); } catch {}
  batchBarDragState = null;
}
window.addEventListener('pointerup', endBatchBarDrag);
window.addEventListener('pointercancel', endBatchBarDrag);

adminQuotaBarEl?.addEventListener('keydown', (e) => {
  const handle = e.target.closest('button[data-qbar-handle]');
  if (!handle) return;
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  const idx = Number(handle.getAttribute('data-qbar-handle'));
  const active = getBatchActiveMembers();
  if (!Number.isInteger(idx) || active.length < 2) return;
  e.preventDefault();
  const baseCum = [];
  let run = 0;
  for (const m of active) {
    run = roundQuota1(run + getBatchNumericVal(m));
    baseCum.push(Math.min(100, run));
  }
  const delta = (e.key === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 5 : 1);
  applyBatchBarPosition(idx, baseCum[idx] + delta, baseCum);
});

function applyInverseHistoryToBatchDraft({ active, targetScope, histData, labelZh, labelEn, fromSnapshotCard = false }) {
  const computeAllocForScope = (scKey, scopeHistObj) => {
    const entries = active.map((m) => ({
      id: m.id,
      excludedZero: draftEffectiveScopePin(m, scKey) === 0,
      neutral: Boolean(scopeHistObj?.byMember?.[m.id]?.neutral),
      usedPct: Number(scopeHistObj?.byMember?.[m.id]?.poolUsedPct ?? 0) / Math.max(1, Number(scopeHistObj?.segmentCount) || 1),
    }));
    return computeInverseQuotaAllocation(entries, 5);
  };
  const writeAllocToScope = (scKey, alloc) => {
    for (const m of active) {
      setBatchRawVal(m.id, String(alloc[m.id] ?? 0), scKey);
    }
  };

  if (!histData || !histData.available) {
    const alloc = computeAllocForScope(targetScope, null);
    writeAllocToScope(targetScope, alloc);
    if (targetScope === 'total' && (anyActiveHasPoolOverride(active) || anyDraftHasPoolOverride(active))) {
      setBatchClearOverridesState(true, active);
    }
    setBatchNotice(
      '暂无历史周用量记录，已按均分基准填入（0% 成员保持 0%）',
      'No weekly usage history yet — filled equal baseline (0% members kept)',
    );
    return;
  }

  if (targetScope !== 'total') {
    const poolHist = histData.pools?.[targetScope]?.available ? histData.pools[targetScope] : histData.total;
    const alloc = computeAllocForScope(targetScope, poolHist);
    writeAllocToScope(targetScope, alloc);
    const scMeta = getScopeMeta(targetScope);
    setBatchNotice(
      fromSnapshotCard
        ? '已按 ' + labelZh + ' 周快照反向生成 ' + scMeta.fullZh + '比例（5% 保底，确认后点「保存全部」生效）'
        : '已按' + labelZh + '反向生成 ' + scMeta.fullZh + '比例（5% 保底）',
      fromSnapshotCard
        ? 'Rebalanced ' + scMeta.fullEn + ' from ' + labelEn + ' snapshot (5% floor)'
        : 'Allocated ' + scMeta.fullEn + ' inversely from ' + labelEn + ' (5% floor)',
    );
    return;
  }

  const totalAlloc = computeAllocForScope('total', histData.total);
  writeAllocToScope('total', totalAlloc);

  const hasGem = Boolean(histData.pools?.gemini?.available);
  const has3p = Boolean(histData.pools?.thirdParty?.available);
  const hadPoolOv = anyActiveHasPoolOverride(active) || anyDraftHasPoolOverride(active);
  const gemAlloc = computeAllocForScope('gemini', hasGem ? histData.pools.gemini : histData.total);
  const tpAlloc = computeAllocForScope('thirdParty', has3p ? histData.pools.thirdParty : histData.total);
  const poolsDiffer = active.some(
    (m) =>
      Math.abs(Number(gemAlloc[m.id] ?? 0) - Number(tpAlloc[m.id] ?? 0)) > 0.05 ||
      Math.abs(Number(gemAlloc[m.id] ?? 0) - Number(totalAlloc[m.id] ?? 0)) > 0.05 ||
      Math.abs(Number(tpAlloc[m.id] ?? 0) - Number(totalAlloc[m.id] ?? 0)) > 0.05,
  );

  if ((hasGem && has3p && (poolsDiffer || hadPoolOv)) || (hadPoolOv && poolsDiffer)) {
    writeAllocToScope('gemini', gemAlloc);
    writeAllocToScope('thirdParty', tpAlloc);
    batchClearPoolOverrides = false;
    setBatchNotice(
      fromSnapshotCard
        ? '已按 ' + labelZh + ' 周快照反向生成双池比例（5% 保底，确认后点「保存全部」生效）'
        : '已按' + labelZh + '反向生成（默认 + Gemini / Claude 双池独立比例，5% 保底，可切标签微调后保存）',
      fromSnapshotCard
        ? 'Rebalanced Default, Gemini & Claude pools from ' + labelEn + ' snapshot (5% floor)'
        : 'Allocated inversely from ' + labelEn + ' across Default, Gemini & Claude pools (5% floor)',
    );
    return;
  }

  if (hadPoolOv) {
    setBatchClearOverridesState(true, active);
  } else {
    for (const m of active) {
      batchQuotaDraftByScope.gemini[m.id] = '';
      batchQuotaDraftByScope.thirdParty[m.id] = '';
    }
    batchClearPoolOverrides = false;
  }
  setBatchNotice(
    fromSnapshotCard
      ? '已按 ' + labelZh + ' 周快照反向生成比例（5% 保底，确认后点「保存全部」生效）'
      : '已按' + labelZh + '反向生成比例（5% 保底，可微调后保存）',
    fromSnapshotCard
      ? 'Rebalanced from ' + labelEn + ' snapshot (5% floor)'
      : 'Allocated inversely from ' + labelEn + ' (5% floor)',
  );
}

adminQuotaBarEl?.addEventListener('input', (e) => {
  const rng = e.target.closest('input[data-batch-range]');
  if (rng) {
    const mid = rng.getAttribute('data-batch-range');
    if (mid) applyBatchRangeValue(mid, Number(rng.value));
    return;
  }
  const inp = e.target.closest('input[data-batch-qid]');
  if (!inp) return;
  const mid = inp.getAttribute('data-batch-qid');
  if (!mid) return;
  batchRangeDragSnap = null;
  setBatchNotice('', '');
  setBatchRawVal(mid, inp.value, batchQuotaScope);
  updateBatchQuotaVisuals();
});

adminQuotaBarEl?.addEventListener('change', (e) => {
  if (e.target.closest('input[data-batch-range]')) {
    batchRangeDragSnap = null;
    return;
  }
  const clearChk = e.target.closest('#batchClearOverridesChk');
  if (clearChk) {
    setBatchClearOverridesState(Boolean(clearChk.checked));
    setBatchNotice('', '');
    renderAdminQuotaSummaryBar();
  }
});

adminQuotaBarEl?.addEventListener('click', async (e) => {
  if (e.target.closest('#jumpSnapshotsTabBtn')) {
    activateAdminTab('snapshots');
    return;
  }
  const viewTab = e.target.closest('button[data-view-scope]');
  if (viewTab) {
    batchQuotaScope = viewTab.getAttribute('data-view-scope') || 'total';
    renderAdminQuotaSummaryBar();
    return;
  }
  const histTab = e.target.closest('button[data-hist-period]');
  if (histTab) {
    const nextHist = histTab.getAttribute('data-hist-period') || 'previous';
    if (nextHist !== batchHistoryPeriod) {
      batchHistoryPeriod = nextHist;
      renderAdminQuotaSummaryBar();
    }
    return;
  }
  const batchTab = e.target.closest('button[data-batch-scope]');
  if (batchTab) {
    const nextScope = batchTab.getAttribute('data-batch-scope') || 'total';
    if (nextScope !== batchQuotaScope) {
      batchQuotaScope = nextScope;
      batchRangeDragSnap = null;
      renderAdminQuotaSummaryBar();
    }
    return;
  }
  if (e.target.closest('#openBatchQuotaBtn')) {
    initAllBatchDrafts();
    batchQuotaOpen = true;
    renderAdminQuotaSummaryBar();
    return;
  }
  if (e.target.closest('#cancelBatchQuotaBtn')) {
    resetBatchQuotaEditor();
    renderAdminQuotaSummaryBar();
    return;
  }
  if (e.target.closest('#equalBatchQuotaBtn')) {
    const active = getBatchActiveMembers();
    if (!active.length) return;
    batchRangeDragSnap = null;
    const baseUnits = Math.floor(1000 / active.length);
    let remUnits = 1000 - baseUnits * active.length;
    for (const m of active) {
      const units = baseUnits + (remUnits > 0 ? 1 : 0);
      if (remUnits > 0) remUnits -= 1;
      setBatchRawVal(m.id, String(roundQuota1(units / 10)), batchQuotaScope);
    }
    if (batchQuotaScope === 'total') {
      if (anyActiveHasPoolOverride(active) || anyDraftHasPoolOverride(active)) {
        setBatchClearOverridesState(true, active);
      }
      setBatchNotice(
        '已一键平均录入全部成员' + (batchClearPoolOverrides ? '（默认清空独立池覆盖，可取消勾选保留）' : ''),
        'Split evenly across all members' + (batchClearPoolOverrides ? ' (clearing pool overrides on save)' : ''),
      );
    } else {
      const scMeta = getScopeMeta(batchQuotaScope);
      setBatchNotice(
        '已将 ' + scMeta.fullZh + '一键均分',
        'Split ' + scMeta.fullEn + ' evenly',
      );
    }
    renderAdminQuotaSummaryBar();
    return;
  }
  if (e.target.closest('#historyBatchQuotaBtn')) {
    const active = getBatchActiveMembers();
    if (!active.length) return;
    batchRangeDragSnap = null;
    const histCtx = getActiveBatchHistoryContext();
    const pData = histCtx.data;
    const pLabelZh = histCtx.key === 'previous'
      ? (pData?.kind === 'snapshot' ? '上周期重置前用量' : '上周历史用量')
      : '本周当前用量';
    const pLabelEn = histCtx.key === 'previous' ? 'last cycle usage' : 'current cycle usage';
    applyInverseHistoryToBatchDraft({
      active,
      targetScope: batchQuotaScope,
      histData: pData,
      labelZh: pLabelZh,
      labelEn: pLabelEn,
      fromSnapshotCard: false,
    });
    renderAdminQuotaSummaryBar();
    return;
  }
  const saveBtn = e.target.closest('#saveBatchQuotaBtn');
  if (saveBtn) {
    const active = getBatchActiveMembers();
    const st = evaluateBatchQuotaDraft(active);
    if (st.hasInvalid || st.isOver) {
      updateBatchQuotaVisuals();
      return;
    }
    const items = active.map((m) => {
      const tVal = parseDraftNumberField(getBatchRawVal(m, 'total')).val;
      const gVal = parseDraftNumberField(getBatchRawVal(m, 'gemini')).val;
      const cVal = parseDraftNumberField(getBatchRawVal(m, 'thirdParty')).val;
      return {
        id: m.id,
        quotaPct: tVal,
        quotaPctGemini: gVal,
        quotaPct3p: cVal,
      };
    });
    await withBtnLoading(saveBtn, async () => {
      try {
        await adminReq('/api/admin/members/quotas', {
          method: 'PUT',
          body: JSON.stringify({ items }),
        });
        resetBatchQuotaEditor();
        showToast(lang === 'zh'
          ? '已批量更新全部成员配额比例'
          : 'Updated member quota shares');
        await loadAdmin();
        await fetchBoard({ silent: true });
      } catch (err) {
        const errEl = document.querySelector('#adminQuotaSummaryBar [data-batch-err]');
        if (errEl) {
          errEl.style.color = 'var(--danger)';
          errEl.style.display = 'block';
          errEl.textContent = err.message;
        }
      }
    });
  }
});

function syncNewMemberQuotaHint() {
  const input = document.getElementById('newQuotaPct');
  const hint = document.getElementById('newQuotaLiveHint');
  const maxBtn = document.getElementById('newQuotaMaxBtn');
  const createBtn = document.getElementById('createMemberBtn');
  if (!input || !hint) return;
  const ev = evaluateQuotaDraft(input.value, null);
  input.max = String(ev.maxAllowed);
  input.classList.toggle('is-invalid', !ev.valid);
  hint.className = 'quota-live-hint mono' + (ev.tone ? ' ' + ev.tone : '');
  hint.textContent = ev.text;
  if (maxBtn) {
    if (ev.maxAllowed > 0) {
      maxBtn.style.display = 'inline-flex';
      maxBtn.textContent = lang === 'zh' ? '填满 ' + ev.maxAllowed + '%' : 'Fill ' + ev.maxAllowed + '%';
      maxBtn.dataset.fillVal = String(ev.maxAllowed);
    } else {
      maxBtn.style.display = 'none';
    }
  }
  if (createBtn) {
    createBtn.disabled = createBtn.dataset.seatFull === '1' || !ev.valid;
  }
}

function syncEditMemberQuotaHint(id, updateSummary) {
  const form = document.getElementById('edit-form-' + id);
  if (!form) return;
  const input = form.querySelector('input[data-f="quotaPct"]');
  const gInput = form.querySelector('input[data-f="quotaPctGemini"]');
  const cInput = form.querySelector('input[data-f="quotaPct3p"]');
  const hint = form.querySelector('[data-quota-hint="' + id + '"]');
  const fillBtn = form.querySelector('[data-quota-fill="' + id + '"]');
  const saveBtn = form.querySelector('button[data-act="save-edit"]');
  const errSpan = form.querySelector('[data-edit-err="' + id + '"]');
  if (!input || !hint) return;
  const poolDraft = {
    geminiRaw: gInput ? gInput.value : '',
    thirdPartyRaw: cInput ? cInput.value : '',
  };
  const ev = evaluateQuotaDraft(input.value, id, poolDraft);
  input.max = String(ev.maxAllowed);
  input.classList.toggle('is-invalid', !ev.valid);
  hint.className = 'quota-live-hint mono' + (ev.tone ? ' ' + ev.tone : '');
  hint.textContent = ev.text;
  if (fillBtn) {
    if (ev.maxAllowed > 0) {
      fillBtn.style.display = 'inline-flex';
      fillBtn.textContent = lang === 'zh' ? '设为上限 ' + ev.maxAllowed + '%' : 'Max ' + ev.maxAllowed + '%';
      fillBtn.dataset.fillVal = String(ev.maxAllowed);
    } else {
      fillBtn.style.display = 'none';
    }
  }
  if (saveBtn) saveBtn.disabled = !ev.valid;
  if (errSpan && ev.valid) errSpan.textContent = '';
  if (updateSummary) {
    renderAdminQuotaSummaryBar(id, {
      quotaPct: parseQuotaValOrNull(input.value),
      quotaPctGemini: parseQuotaValOrNull(poolDraft.geminiRaw),
      quotaPct3p: parseQuotaValOrNull(poolDraft.thirdPartyRaw),
    });
  }
}

document.getElementById('newQuotaPct')?.addEventListener('input', () => {
  syncNewMemberQuotaHint();
  renderAdminQuotaSummaryBar('__new__', document.getElementById('newQuotaPct').value);
});
document.getElementById('newQuotaMaxBtn')?.addEventListener('click', () => {
  const btn = document.getElementById('newQuotaMaxBtn');
  const inp = document.getElementById('newQuotaPct');
  if (!btn || !inp || !btn.dataset.fillVal) return;
  inp.value = btn.dataset.fillVal;
  syncNewMemberQuotaHint();
  renderAdminQuotaSummaryBar('__new__', inp.value);
  inp.focus();
});

function manualLockFields(member, quota) {
  const zh = lang === 'zh';
  const lock = member.lock?.source === 'manual' ? member.lock : null;
  const pool = lock?.manualPool || 'all';
  const option = (value, label) => '<option value="' + value + '" data-reset="' +
    (Number(quota?.[value]?.weeklyResetAt) || 0) + '"' + (value === pool ? ' selected' : '') + '>' + esc(label) + '</option>';
  return '<div class="manual-lock-fields" data-lock-fields hidden><div class="row-2">' +
    '<div class="field"><label>' + (zh ? '暂停范围' : 'Pause scope') + '</label>' +
    '<select data-f="lockPool" aria-label="' + (zh ? '暂停范围' : 'Pause scope') + '" data-original="' + esc(pool) + '">' +
    option('all', zh ? '全部模型池' : 'All pools') + option('gemini', zh ? '仅 Gemini' : 'Gemini only') +
    option('thirdParty', zh ? '仅 Claude' : 'Claude only') + '</select></div>' +
    '<div class="field"><label>' + (zh ? '解除时间' : 'Release') + '</label>' +
    '<select data-f="lockExpiry" data-until="' + (Number(lock?.until) || 0) + '" aria-label="' +
    (zh ? '解除时间' : 'Release') + '"></select></div>' +
    '</div><div class="manual-scope-note" data-lock-hint aria-live="polite"></div></div>';
}

function manualExpiryChoices(value, canReset, keepUntil) {
  const zh = lang === 'zh';
  const choices = [['manual', zh ? '手动解除' : 'Until manually released']];
  if (keepUntil) choices.unshift(['keep', (zh ? '保留至 ' : 'Keep until ') + fmtBoardTime(keepUntil)]);
  if (canReset) choices.push(['reset', zh ? '该池本周重置时' : 'At weekly pool reset']);
  if (!choices.some(([key]) => key === value)) choices.unshift(['', zh ? '请选择解除时间' : 'Choose when to release']);
  return choices;
}

function syncManualLockFields(form, restoreExpiry) {
  const fields = form?.querySelector('[data-lock-fields]');
  if (!fields) return;
  fields.hidden = form.querySelector('[data-f="lockMode"]').value !== 'locked';
  const zh = lang === 'zh';
  const scope = fields.querySelector('[data-f="lockPool"]');
  const expiry = fields.querySelector('[data-f="lockExpiry"]');
  const reset = Number(scope.selectedOptions[0]?.dataset.reset);
  const canReset = scope.value !== 'all' && reset > Date.now();
  const until = Number(expiry.dataset.until);
  const keepUntil = scope.value === scope.dataset.original && until > Date.now() ? until : 0;
  const selected = restoreExpiry ?? expiry.value;
  const choices = manualExpiryChoices(selected, canReset, keepUntil);
  expiry.replaceChildren(...choices.map(([key, label]) => new Option(label, key, false, key === selected)));
  syncCustomSelects(form);
  if (fields.hidden) return;
  const msg = scope.value === 'all'
    ? (zh ? '手动锁定全部模型池。' : 'All model pools will be paused.')
    : canReset
      ? (zh ? '该池本轮重置时间为 ' : 'This pool resets at ') + fmtBoardTime(reset) +
        (zh ? '。到期后恢复原自动策略。' : '. Timed pauses revert to the original policy.')
      : (zh ? '重置时间未知，请先刷新额度或选择手动解除。' : 'Reset unknown. Refresh quota or release manually.');
  fields.querySelector('[data-lock-hint]').textContent = msg;
}

document.getElementById('adminMemberList').addEventListener('change', (e) => {
  const chk = e.target.closest('input[data-clear-lock-mid]');
  if (chk) {
    const mid = chk.getAttribute('data-clear-lock-mid');
    const form = document.getElementById('edit-form-' + mid);
    const sel = form?.querySelector('select[data-f="lockMode"]');
    if (sel) sel.value = chk.checked ? 'auto' : 'locked';
    syncManualLockFields(form);
    return;
  }
  const sel = e.target.closest('select[data-f="lockMode"]');
  if (sel) {
    const form = sel.closest('.member-edit-form');
    const chk2 = form?.querySelector('input[data-f="clearManualLock"]');
    if (chk2) chk2.checked = sel.value === 'auto';
  }
  if (sel || e.target.matches('[data-f="lockPool"], [data-f="lockExpiry"]')) {
    syncManualLockFields(e.target.closest('.member-edit-form'));
  }
});

function boardDateTimeValue(input) {
  // datetime-local encodes the wall clock as a UTC number, regardless of the browser's time zone.
  return input.valueAsNumber - Number(input.dataset.tzMin) * 60_000;
}
function updateUsageStartHint(input) {
  const hint = input.parentElement.querySelector('[data-usage-hint]');
  hint.textContent = usageStartHint(boardDateTimeValue(input), Number(input.dataset.tzMin));
}
document.getElementById('adminMemberList').addEventListener('input', (e) => {
  if (e.target.matches('input[data-f="usageSince"]')) return updateUsageStartHint(e.target);
  const inp = e.target.closest('input[data-quota-mid]');
  if (!inp) return;
  const id = inp.getAttribute('data-quota-mid');
  if (id) syncEditMemberQuotaHint(id, true);
});

document.getElementById('adminMemberList').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const act = btn.getAttribute('data-act');
  const id = btn.getAttribute('data-id');
  if (!id) return;

  if (act === 'fill-quota') {
    const form = document.getElementById('edit-form-' + id);
    const inp = form?.querySelector('input[data-f="quotaPct"]');
    if (inp && btn.dataset.fillVal) {
      inp.value = btn.dataset.fillVal;
      syncEditMemberQuotaHint(id, true);
      inp.focus();
    }
    return;
  }
  const resetMemberEditForm = (form, mid) => {
    if (!form) return;
    const savedM = (adminMembersCache || []).find((x) => x.id === mid);
    if (savedM) {
      const setVal = (f, v) => {
        const el = form.querySelector('[data-f="' + f + '"]');
        if (el) el.value = v;
      };
      setVal('name', savedM.name || '');
      setVal('role', savedM.role === 'manager' ? 'manager' : 'member');
      setVal('color', savedM.color || '#0891b2');
      setVal('quotaPct', savedM.quota_pct ?? '');
      setVal('quotaPctGemini', savedM.quota_pct_gemini ?? '');
      setVal('quotaPct3p', savedM.quota_pct_3p ?? '');
      const savedLock = savedM.lock;
      setVal('lockMode', savedLock?.mode || 'auto');
      setVal('lockReason', savedLock?.mode === 'auto' ? '' : savedM.lock_reason || '');
      setVal('lockPool', savedLock?.manualPool || 'all');
      syncManualLockFields(form, savedLock?.source === 'manual' && savedLock.until ? 'keep' : 'manual');
      setVal('email', '');
    }
    const sinceInp = form.querySelector('input[data-f="usageSince"]');
    if (sinceInp) {
      sinceInp.value = sinceInp.getAttribute('data-orig-val') || '';
      updateUsageStartHint(sinceInp);
    }
    const purgeChk = form.querySelector('input[data-f="purgeBeforeUsageSince"]');
    if (purgeChk) purgeChk.checked = false;
    const clearLockChk = form.querySelector('input[data-f="clearManualLock"]');
    if (clearLockChk) clearLockChk.checked = false;
    const errSpan = form.querySelector('[data-edit-err="' + mid + '"]');
    if (errSpan) errSpan.textContent = '';
  };

  if (act === 'lock') {
    const form = document.getElementById('edit-form-' + id);
    if (!form.classList.contains('open')) resetMemberEditForm(form, id);
    form.classList.add('open');
    form.querySelector('[data-f="lockMode"]').value = 'locked';
    syncManualLockFields(form);
    const scope = form.querySelector('[data-f="lockPool"]');
    (scope._cselectBtn || scope).focus();
    return;
  }
  if (act === 'edit') {
    const form = document.getElementById('edit-form-' + id);
    const isNowOpen = form?.classList.toggle('open');
    if (isNowOpen) {
      resetMemberEditForm(form, id);
      syncEditMemberQuotaHint(id, true);
    } else {
      resetMemberEditForm(form, id);
      renderAdminQuotaSummaryBar();
    }
    return;
  }
  if (act === 'cancel-edit') {
    const form = document.getElementById('edit-form-' + id);
    form?.classList.remove('open');
    resetMemberEditForm(form, id);
    syncEditMemberQuotaHint(id, false);
    renderAdminQuotaSummaryBar();
    return;
  }
  if (act === 'save-edit') {
    const form = document.getElementById('edit-form-' + id);
    if (!form) return;
    const errSpan = form.querySelector('[data-edit-err="' + id + '"]');
    if (errSpan) errSpan.textContent = '';
    const val = (f) => form.querySelector('[data-f="' + f + '"]').value;
    const quotaDraft = evaluateQuotaDraft(val('quotaPct'), id, {
      geminiRaw: val('quotaPctGemini'),
      thirdPartyRaw: val('quotaPct3p'),
    });
    if (!quotaDraft.valid) {
      syncEditMemberQuotaHint(id, true);
      if (errSpan) errSpan.textContent = quotaDraft.text;
      return;
    }
    const numOrNull = (f) => { const v = val(f).trim(); return v === '' ? null : Number(v); };
    for (const f of ['quotaPctGemini', 'quotaPct3p']) {
      const pv = numOrNull(f);
      if (pv !== null && !(Number.isFinite(pv) && pv >= 0 && pv <= 100)) {
        if (errSpan) errSpan.textContent = lang === 'zh' ? '池份额需为 0 到 100 之间的数字' : 'Pool share must be between 0 and 100';
        return;
      }
    }
    const emailInput = val('email').trim();
    const clearManualChk = form.querySelector('input[data-f="clearManualLock"]');
    const restoreAutoFromManual = Boolean(clearManualChk && clearManualChk.checked);
    const selLockMode = val('lockMode');
    const effectiveLockMode = restoreAutoFromManual && selLockMode === 'locked' ? 'auto' : selLockMode;
    const clearingManualLock = restoreAutoFromManual && effectiveLockMode === 'auto';
    const patchBody = {
      name: val('name').trim(),
      role: val('role'),
      color: val('color'),
      quotaPct: numOrNull('quotaPct'),
      quotaPctGemini: numOrNull('quotaPctGemini'),
      quotaPct3p: numOrNull('quotaPct3p'),
      lockMode: effectiveLockMode,
      lockReason: clearingManualLock ? '' : val('lockReason').trim(),
      ...(clearingManualLock ? { lockUntil: null } : {}),
    };
    if (effectiveLockMode === 'locked') {
      patchBody.lockPool = val('lockPool');
      const expiry = val('lockExpiry');
      if (!expiry) {
        if (errSpan) errSpan.textContent = lang === 'zh' ? '请重新选择解除时间。' : 'Choose when to release the pause.';
        return;
      }
      if (expiry === 'reset') {
        const reset = Number(form.querySelector('[data-f="lockPool"]').selectedOptions[0]?.dataset.reset);
        if (!(reset > Date.now())) {
          if (errSpan) errSpan.textContent = lang === 'zh' ? '重置时间未知或已过期，请刷新额度。' : 'Reset time unavailable. Refresh quota.';
          return;
        }
        patchBody.lockUntilReset = true;
        patchBody.expectedResetAt = reset;
      } else {
        patchBody.lockUntil = expiry === 'keep' ? Number(form.querySelector('[data-f="lockExpiry"]').dataset.until) : null;
      }
    }
    const usageSinceEl = form.querySelector('input[data-f="usageSince"]');
    if (usageSinceEl) {
      const origSinceVal = usageSinceEl.getAttribute('data-orig-val') || '';
      const nextSinceVal = usageSinceEl.value.trim();
      if (nextSinceVal !== origSinceVal) {
        if (nextSinceVal === '') {
          patchBody.usageSince = null;
        } else {
          const parsedTs = boardDateTimeValue(usageSinceEl);
          if (!Number.isFinite(parsedTs) || parsedTs <= 0) {
            if (errSpan) errSpan.textContent = lang === 'zh' ? '起计时间格式无效' : 'Invalid cutoff datetime';
            return;
          }
          patchBody.usageSince = parsedTs;
        }
      }
    }
    const purgeSinceChk = form.querySelector('input[data-f="purgeBeforeUsageSince"]');
    if (purgeSinceChk && purgeSinceChk.checked) {
      const savedM = (adminMembersCache || []).find((x) => x.id === id);
      const effectiveSince = Object.prototype.hasOwnProperty.call(patchBody, 'usageSince')
        ? patchBody.usageSince
        : (savedM && savedM.usage_since ? Number(savedM.usage_since) : null);
      if (effectiveSince) {
        const elTzMin = Number(usageSinceEl?.getAttribute('data-tz-min'));
        const tzMinForConfirm = Number.isFinite(elTzMin) ? elTzMin : boardTzOffsetMin;
        const dConfirm = new Date(usageStartHour(effectiveSince) + tzMinForConfirm * 60_000);
        const pad2 = (n) => String(n).padStart(2, '0');
        const cutoffLabel = Number.isNaN(dConfirm.getTime())
          ? ''
          : dConfirm.getUTCFullYear() + '-' + pad2(dConfirm.getUTCMonth() + 1) + '-' + pad2(dConfirm.getUTCDate()) + ' ' + pad2(dConfirm.getUTCHours()) + ':' + pad2(dConfirm.getUTCMinutes());
        const confirmMsg =
          lang === 'zh'
            ? '确定永久删除该成员在 ' + (cutoffLabel || '起计时间') + ' 之前已入库的历史用量记录吗？此操作不可撤销。'
            : 'Permanently delete historical usage buckets recorded before ' + (cutoffLabel || 'the cutoff') + ' for this member? This cannot be undone.';
        const confirmed = typeof showConfirmDialog === 'function'
          ? await showConfirmDialog({
              title: lang === 'zh' ? '清理起计前历史记录' : 'Purge Pre-Cutoff History',
              message: confirmMsg,
              confirmText: lang === 'zh' ? '确认永久清理' : 'Purge history',
            })
          : !(typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(confirmMsg));
        if (!confirmed) {
          return;
        }
        patchBody.purgeBeforeUsageSince = true;
      }
    }
    if (emailInput !== '') patchBody.email = emailInput;
    await withBtnLoading(btn, async () => {
      try {
        const res = await adminReq('/api/admin/members/' + encodeURIComponent(id), {
          method: 'PATCH',
          body: JSON.stringify(patchBody),
        });
        const purged = Number(res?.purgedBeforeCutoff || 0);
        const saved = purged > 0
          ? (lang === 'zh' ? '已保存成员设置，并清理 ' + purged + ' 条起计前历史记录' : 'Member updated & purged ' + purged + ' pre-cutoff buckets')
          : (lang === 'zh' ? '已保存成员设置' : 'Member updated');
        showToast([saved, usageStartHint(res.usageSince)].filter(Boolean).join(' · '));
        await loadAdmin();
        await fetchBoard({ silent: true });
      } catch (err) {
        if (errSpan) errSpan.textContent = err.message;
      }
    });
    return;
  }
  if (act === 'unlock') {
    const lockSrc = btn.getAttribute('data-lock-src') || 'manual';
    const rawLockUntil = Number(btn.getAttribute('data-lock-until') || 0);
    const nextLockMode = lockSrc === 'auto-quota' || lockSrc === 'auto-cap' ? 'unlocked' : 'auto';
    const cycleExemptUntil = nextLockMode === 'unlocked' && rawLockUntil > Date.now() ? rawLockUntil : null;
    await withBtnLoading(btn, async () => {
      await adminReq('/api/admin/members/' + encodeURIComponent(id), {
        method: 'PATCH',
        body: JSON.stringify({
          lockMode: nextLockMode,
          ...(nextLockMode === 'auto' ? { lockReason: '', lockUntil: null } : {}),
          ...(nextLockMode === 'unlocked' ? { lockUntil: cycleExemptUntil } : {}),
        }),
      });
      showToast(
        nextLockMode === 'unlocked'
            ? (lang === 'zh'
                ? (cycleExemptUntil ? '已解锁并豁免本轮自动锁（重置后自动恢复）' : '已解锁并豁免自动锁')
                : (cycleExemptUntil ? 'Unlocked for this cycle (auto-restores on reset)' : 'Unlocked and exempted from auto-lock'))
            : (lang === 'zh' ? '已解除手动锁定，恢复自动策略' : 'Manual pause cleared. Automatic policy restored.'),
      );
      await loadAdmin();
      await fetchBoard({ silent: true });
    });
    return;
  }
  if (act === 'toggle') {
    const isActive = btn.getAttribute('data-active') === '1';
    await withBtnLoading(btn, async () => {
      try {
        await adminReq('/api/admin/members/' + encodeURIComponent(id), {
          method: 'PATCH',
          body: JSON.stringify({ active: !isActive }),
        });
        showToast(lang === 'zh' ? (isActive ? '已停用成员' : '已恢复成员') : (isActive ? 'Member paused' : 'Member resumed'));
        await loadAdmin();
        await fetchBoard({ silent: true });
      } catch (err) {
        showToast(err.message || (lang === 'zh' ? '操作失败' : 'Action failed'), 'err');
      }
    });
    return;
  }
  if (act === 'add-device') {
    await withBtnLoading(btn, async () => {
      try {
        const res = await adminReq('/api/admin/members/' + encodeURIComponent(id) + '/device-invite', {
          method: 'POST',
          body: JSON.stringify({}),
        });
        showInvite(res.inviteUri, res.member.name, { mode: 'add-device' });
        document.getElementById('newInviteOut')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        showToast(lang === 'zh' ? '已生成新增设备接入命令（原有设备不受影响）' : 'Device invite generated (existing devices kept)');
      } catch (err) {
        showToast(err.message || (lang === 'zh' ? '生成失败' : 'Failed'), 'err');
      }
    });
    return;
  }
  if (act === 'rotate') {
    const memberObj = (adminMembersCache || []).find((x) => x.id === id);
    const ok = await showConfirmDialog({
      title: lang === 'zh' ? '重置专属邀请码？' : 'Rotate invite code?',
      message: lang === 'zh'
        ? '重置「' + (memberObj?.name || '') + '」的邀请码会立即吊销该成员所有已登录设备的同步凭证。如果只是为该成员新增第二台电脑，请取消并点击「新增设备码」。'
        : 'Rotating the invite for "' + (memberObj?.name || '') + '" immediately revokes all existing devices for this member. To enroll another computer while keeping current devices signed in, cancel and click "Add device" instead.',
      confirmText: lang === 'zh' ? '确认重置并吊销旧码' : 'Rotate & revoke old',
    });
    if (!ok) return;
    await withBtnLoading(btn, async () => {
      const res = await adminReq('/api/admin/members/' + encodeURIComponent(id) + '/rotate', { method: 'POST' });
      showInvite(res.inviteUri, res.member.name, { mode: 'rotate' });
      document.getElementById('newInviteOut')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      showToast(lang === 'zh' ? '已重置专属接入命令，旧设备码已吊销' : 'Invite rotated; old tokens revoked');
    });
    return;
  }
  if (act === 'delete-device') {
    const devId = btn.getAttribute('data-dev-id') || '';
    if (!devId) return;
    const shortId = '#' + String(devId).slice(-4);
    const devLabel = btn.getAttribute('data-dev-label') || shortId;
    const memberName = btn.getAttribute('data-member-name') || '';
    const choice = await showConfirmDialog({
      title: (lang === 'zh' ? '移除设备 ' : 'Remove device ') + shortId,
      message: lang === 'zh'
        ? '确认从「' + memberName + '」移除设备 ' + devLabel + '？默认保留该设备已上报的历史用量（不会重复计费）。如该旧设备仍在后台运行且不再使用，建议点击「重置码」或在该机执行 agy-family leave，以免下次同步时再次出现在设备列表中。'
        : 'Remove device ' + devLabel + ' from "' + memberName + '"? Reported usage history is kept by default without double-counting. If that machine is still running in the background, rotate the member invite code or run "agy-family leave" on it so it does not re-appear on future syncs.',
      checkboxLabel: lang === 'zh'
        ? '同时永久清除该设备已上报的历史用量（不可撤销）'
        : 'Also permanently delete historical usage reported by this device (cannot be undone)',
      checkboxDefault: false,
      confirmText: lang === 'zh' ? '确认删除' : 'Remove device',
    });
    if (!choice || !choice.confirmed) return;
    const purgeUsage = Boolean(choice.checked);
    await withBtnLoading(btn, async () => {
      try {
        const res = await adminReq(
          '/api/admin/members/' + encodeURIComponent(id) + '/devices/' + encodeURIComponent(devId) + (purgeUsage ? '?purgeUsage=1' : ''),
          {
            method: 'DELETE',
            body: JSON.stringify({ purgeUsage }),
          },
        );
        const purged = Number(res?.purgedBuckets || 0);
        showToast(
          purgeUsage
            ? (lang === 'zh'
                ? '已删除设备 ' + shortId + (purged > 0 ? '，并清除 ' + purged + ' 条历史记录' : '')
                : 'Removed device ' + shortId + (purged > 0 ? ' & purged ' + purged + ' buckets' : ''))
            : (lang === 'zh'
                ? '已删除设备 ' + shortId + '（已保留历史用量）'
                : 'Removed device ' + shortId + ' (usage history kept)'),
        );
        await loadAdmin();
        await fetchBoard({ silent: true });
      } catch (err) {
        showToast(err.message || (lang === 'zh' ? '删除设备失败' : 'Failed to remove device'), 'err');
      }
    });
    return;
  }
  if (act === 'delete') {
    const ok = await showConfirmDialog({
      title: lang === 'zh' ? '移除家庭成员' : 'Remove family member',
      message: lang === 'zh' ? '确认移除该成员并清空其统计数据？移除后其登录会话将立即失效。' : 'Remove this member and clear their usage records? Their web session will be revoked immediately.',
      confirmText: lang === 'zh' ? '确认移除' : 'Remove',
    });
    if (!ok) return;
    await withBtnLoading(btn, async () => {
      await adminReq('/api/admin/members/' + encodeURIComponent(id), { method: 'DELETE' });
      if (expandedMemberId === id) expandedMemberId = null;
      await loadAdmin();
      await fetchBoard({ silent: true });
    });
  }
});

function fmtSnapWindowRange(startMs, endMs, tzMin) {
  const off = (Number.isFinite(Number(tzMin)) ? Number(tzMin) : boardTzOffsetMin) * 60_000;
  const p = (n) => String(n).padStart(2, '0');
  const fmtDt = (ms, withYear) => {
    if (!ms || !Number.isFinite(Number(ms))) return '';
    const d = new Date(Number(ms) + off);
    if (Number.isNaN(d.getTime())) return '';
    const md = p(d.getUTCMonth() + 1) + '/' + p(d.getUTCDate());
    const hm = p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
    return (withYear ? d.getUTCFullYear() + '/' : '') + md + ' ' + hm;
  };
  const dStart = startMs ? new Date(Number(startMs) + off) : null;
  const dEnd = endMs ? new Date(Number(endMs) + off) : null;
  const curY = new Date(Date.now() + off).getUTCFullYear();
  const showStartYear = Boolean(dStart && dStart.getUTCFullYear() !== curY);
  const showEndYear = Boolean(dEnd && dStart && dEnd.getUTCFullYear() !== dStart.getUTCFullYear());
  const a = fmtDt(startMs, showStartYear);
  const b = fmtDt(endMs, showEndYear);
  if (a && b) return a + ' – ' + b;
  return b || a || (lang === 'zh' ? '近期周期' : 'Recent cycle');
}

function fmtMonthlyDateSpan(startMs, endMs, tzMin) {
  const off = (Number.isFinite(Number(tzMin)) ? Number(tzMin) : boardTzOffsetMin) * 60_000;
  const p = (n) => String(n).padStart(2, '0');
  const fmtMd = (ms, withYear) => {
    if (!ms || !Number.isFinite(Number(ms))) return '';
    const d = new Date(Number(ms) + off);
    if (Number.isNaN(d.getTime())) return '';
    return (withYear ? d.getUTCFullYear() + '/' : '') + p(d.getUTCMonth() + 1) + '/' + p(d.getUTCDate());
  };
  const dStart = startMs ? new Date(Number(startMs) + off) : null;
  const dEnd = endMs ? new Date(Number(endMs) + off) : null;
  const crossYear = Boolean(dStart && dEnd && dStart.getUTCFullYear() !== dEnd.getUTCFullYear());
  const a = fmtMd(startMs, crossYear);
  const b = fmtMd(endMs, crossYear);
  if (a && b) return a + ' – ' + b;
  return b || a || '';
}
function resolvePlanPoolScale(tier) {
  const s = String(tier || '');
  if (/\\bultra\\b/i.test(s)) return 20;
  if (/\\bpro\\b/i.test(s)) return 5;
  return null;
}

function fmtPoolX(pct, scale) {
  const raw = ((Number(pct) || 0) / 100) * scale;
  if (raw <= 0) return '0x';
  if (raw < 0.05) return '<0.1x';
  const r1 = Math.round(raw * 10) / 10;
  return (Number.isInteger(r1) ? String(r1) : r1.toFixed(1)) + 'x';
}

function fmtBillingCycleWindow(billingStartMs, billingEndMs, tzMin) {
  if (!billingStartMs || !billingEndMs) return '';
  const inclusiveEndMs = Math.max(Number(billingStartMs), Number(billingEndMs) - 86_400_000);
  const off = (Number.isFinite(Number(tzMin)) ? Number(tzMin) : boardTzOffsetMin) * 60_000;
  const p = (n) => String(n).padStart(2, '0');
  const dStart = new Date(Number(billingStartMs) + off);
  const dEnd = new Date(inclusiveEndMs + off);
  if (Number.isNaN(dStart.getTime()) || Number.isNaN(dEnd.getTime())) return '';
  const curY = new Date(Date.now() + off).getUTCFullYear();
  const showYear = dStart.getUTCFullYear() !== dEnd.getUTCFullYear() || dStart.getUTCFullYear() !== curY;
  const fmt = (d) => (showYear ? d.getUTCFullYear() + '/' : '') + p(d.getUTCMonth() + 1) + '/' + p(d.getUTCDate());
  return fmt(dStart) + ' – ' + fmt(dEnd);
}

function syncMonthlyWeightBarUi(monthlyRes, opts = {}) {
  const barEl = document.getElementById('adminMonthlyWeightBar');
  if (!barEl) return;
  const zh = lang === 'zh';
  const presets = [
    { key: '6', k: 6, zh: '6:1 推荐', en: '6:1 Rec', tipZh: '满池约 85:15，兼顾 Gemini 算力容量与 Claude 稀缺性', tipEn: '~85:15 full-pool eq., balancing capacity & Claude scarcity' },
    { key: '4', k: 4, zh: '4:1', en: '4:1', tipZh: '满池 80:20，赋予 Claude 更高稀缺权重', tipEn: '80:20 full-pool eq., higher Claude scarcity weight' },
    { key: '10', k: 10, zh: '10:1', en: '10:1', tipZh: '满池约 91:9，更接近真实 Token 容量比', tipEn: '~91:9 full-pool eq., closer to raw token capacity' },
    { key: 'weight_usd', k: null, zh: '加权美金', en: 'Weighted $', tipZh: '按模型额度倍率加权费用直算，不额外给 Claude 稀缺溢价', tipEn: 'Direct quota-multiplier-weighted USD without scarcity premium' },
  ];
  const isPresetActive = (pr) => {
    if (pr.key === 'weight_usd') return adminMonthlyGcMode === 'weight_usd';
    return adminMonthlyGcMode === 'ratio' && Math.abs(Number(adminMonthlyGcWeight) - pr.k) < 1e-6;
  };
  const eqTxt = adminMonthlyGcMode === 'weight_usd'
    ? (zh ? '按模型额度倍率加权费用直算' : 'Direct quota-weighted USD')
    : (zh
        ? '满池折合 G ' + monthlyRes.fullPoolGeminiSharePct + '% : C ' + monthlyRes.fullPoolClaudeSharePct + '% · 得分 = ' + monthlyRes.geminiWeight + '×G + C'
        : 'Full-pool G ' + monthlyRes.fullPoolGeminiSharePct + '% : C ' + monthlyRes.fullPoolClaudeSharePct + '% · Score = ' + monthlyRes.geminiWeight + '×G + C');

  const existingInput = barEl.querySelector('#monthlyCustomKInput');
  const existingDayInput = barEl.querySelector('#monthlyBillingDayInput');
  if (opts.preserveInput && existingInput && existingDayInput) {
    barEl.querySelectorAll('button[data-mo-preset]').forEach((btn) => {
      const pKey = btn.getAttribute('data-mo-preset');
      const pr = presets.find((x) => x.key === pKey);
      btn.classList.toggle('is-active', Boolean(pr && isPresetActive(pr)));
    });
    if (document.activeElement !== existingInput) {
      existingInput.value = String(adminMonthlyGcWeight);
    }
    if (document.activeElement !== existingDayInput) {
      existingDayInput.value = String(adminBillingResetDay);
    }
    const customWrap = barEl.querySelector('.mo-custom-k');
    if (customWrap) customWrap.classList.toggle('is-dim', adminMonthlyGcMode === 'weight_usd');
    const hintEl = barEl.querySelector('#monthlyWeightEqHint');
    if (hintEl) hintEl.textContent = eqTxt;
    return;
  }

  barEl.innerHTML =
    '<div class="mo-toolbar-row">' +
      '<div class="mo-weight-left">' +
        '<span class="mo-weight-lbl">' + esc(zh ? '池折算权重' : 'Pool weight') + '</span>' +
        '<span class="quota-scope-tabs" role="tablist">' +
          presets.map((pr) =>
            '<button type="button" class="quota-scope-tab' + (isPresetActive(pr) ? ' is-active' : '') + '" data-mo-preset="' + pr.key + '" title="' + esc(zh ? pr.tipZh : pr.tipEn) + '">' +
              esc(zh ? pr.zh : pr.en) +
            '</button>',
          ).join('') +
        '</span>' +
      '</div>' +
      '<label class="mo-custom-k mono' + (adminMonthlyGcMode === 'weight_usd' ? ' is-dim' : '') + '" title="' + esc(zh ? '自定义同额度下 Gemini 与 Claude 的折算权重（0.5 – 50）' : 'Custom equivalence ratio between Gemini and Claude pools (0.5 – 50)') + '">' +
        '<span>G : C =</span>' +
        '<input type="number" id="monthlyCustomKInput" class="mono mo-k-input" min="0.5" max="50" step="0.5" value="' + esc(String(adminMonthlyGcWeight)) + '" aria-label="' + esc(zh ? 'Gemini 与 Claude 池折算系数 K' : 'Gemini to Claude pool weight K') + '" />' +
        '<span>: 1</span>' +
      '</label>' +
    '</div>' +
    '<div class="mo-toolbar-row is-sub">' +
      '<label class="mo-billing-day" title="' + esc(zh ? '按订阅付费自然日划分月度计费周期（自动保存至服务端设置）' : 'Group weekly cycles by monthly subscription billing day (saved to board settings)') + '">' +
        '<span class="mo-weight-lbl">' + esc(zh ? '付费账单日' : 'Billing day') + '</span>' +
        '<span class="mo-custom-k mono">' +
          '<span>' + esc(zh ? '每月' : 'Day') + '</span>' +
          '<input type="number" id="monthlyBillingDayInput" class="mono mo-k-input mo-day-input" min="1" max="31" step="1" value="' + esc(String(adminBillingResetDay)) + '" aria-label="' + esc(zh ? '每月付费账单日 (1-31)' : 'Monthly billing day (1-31)') + '" />' +
          (zh ? '<span>日起算</span>' : '') +
        '</span>' +
        '<span class="mo-bday-status mono" id="monthlyBillingDayStatus"></span>' +
      '</label>' +
      '<span class="mo-eq-hint mono" id="monthlyWeightEqHint">' + esc(eqTxt) + '</span>' +
    '</div>';
}

function renderMonthlySnapshotsView(episodes, opts = {}) {
  const listEl = document.getElementById('adminSnapshotsList');
  const countEl = document.getElementById('adminSnapshotsCount');
  const barEl = document.getElementById('adminMonthlyWeightBar');
  if (!listEl) return;

  const zh = lang === 'zh';
  const monthlyRes = computeMonthlyPoolShares(episodes, {
    mode: adminMonthlyGcMode,
    geminiWeight: adminMonthlyGcWeight,
    billingDay: adminBillingResetDay,
    timezoneOffsetMin: boardTzOffsetMin,
    activeMembers: adminMembersCache || [],
    monthlyPlanCost: adminMonthlyPlanCost,
    planTier: adminMasterPlanTier,
  });

  if (barEl) {
    barEl.style.display = 'flex';
    syncMonthlyWeightBarUi(monthlyRes, opts);
  }

  const months = Array.isArray(monthlyRes.months) ? monthlyRes.months : [];
  if (countEl) {
    if (months.length > 0) {
      countEl.style.display = 'inline-flex';
      countEl.textContent = zh ? '共 ' + months.length + ' 期' : months.length + ' cycle' + (months.length > 1 ? 's' : '');
    } else {
      countEl.style.display = 'none';
    }
  }

  if (!months.length) {
    listEl.innerHTML =
      '<div class="wk-snap-empty">' +
        esc(zh
          ? '暂无可汇总的月度数据。成员同步用量与订阅额度后，系统将自动按周封存并在此汇总每人每计费周期的真实综合占比。'
          : 'No billing cycle data yet. Once weekly usage snapshots are recorded, member true shares appear here automatically.') +
      '</div>';
    return;
  }

  const hasPlanSplit = adminMonthlyPlanCost > 0;

  listEl.innerHTML = months.map((mo) => {
    const cycleRangeTitle = fmtBillingCycleWindow(mo.billingStartMs, mo.billingEndMs, boardTzOffsetMin) || mo.monthKey;
    const capturedSpanTxt = fmtMonthlyDateSpan(mo.windowStartMs, mo.windowEndMs, boardTzOffsetMin);
    const cycleTip = capturedSpanTxt
      ? (zh ? '已覆盖周周期窗口：' + capturedSpanTxt : 'Covered weekly windows: ' + capturedSpanTxt)
      : '';
    const cycleBadge = '<span class="ntag ntag-gray mono"' + (cycleTip ? ' title="' + esc(cycleTip) + '"' : '') + '>' +
      esc(zh ? '已统计 ' + mo.cycleCount + ' 周' : mo.cycleCount + ' wk' + (mo.cycleCount > 1 ? 's' : '')) +
      '</span>';
    const statusBadge = mo.hasCurrent
      ? '<span class="ntag ntag-good">' + esc(zh ? '进行中 · 含本周实时' : 'Current · live') + '</span>'
      : '<span class="ntag ntag-ver">' + esc(zh ? '已结清' : 'Settled') + '</span>';
    const fallbackBadge = mo.hasBucketFallback
      ? '<span class="ntag ntag-gray">' + esc(zh ? '含账单回溯' : '7d rollup') + '</span>'
      : '';

    const moScale = mo.planScale || resolvePlanPoolScale(mo.planTier || adminMasterPlanTier);
    const summaryChips = [];
    if (mo.geminiAvailableWeeks > 0 || mo.geminiPoolConsumedPct > 0) {
      summaryChips.push(
        moScale
          ? (zh ? 'G 池 ' : 'G ') + fmtPoolX(mo.geminiPoolConsumedPct, moScale) + ' / ' + fmtPoolX(Math.max(1, mo.geminiPoolSegments || mo.geminiAvailableWeeks) * 100, moScale)
          : (zh ? 'G 池累计 ' : 'G sum ') + mo.geminiPoolConsumedPct + '%',
      );
    }
    if (mo.claudeAvailableWeeks > 0 || mo.claudePoolConsumedPct > 0) {
      summaryChips.push(
        moScale
          ? (zh ? 'C 池 ' : 'C ') + fmtPoolX(mo.claudePoolConsumedPct, moScale) + ' / ' + fmtPoolX(Math.max(1, mo.claudePoolSegments || mo.claudeAvailableWeeks) * 100, moScale)
          : (zh ? 'C 池累计 ' : 'C sum ') + mo.claudePoolConsumedPct + '%',
      );
    }
    if (mo.totalUsd > 0) {
      summaryChips.push(fmtUsd(mo.totalUsd));
    }
    const summaryRightHtml = summaryChips.length > 0
      ? '<div class="mo-card-totals mono">' + summaryChips.map((c) => '<span class="wk-snap-chip">' + esc(c) + '</span>').join('<span class="wk-snap-sep">·</span>') + '</div>'
      : '';

    let segSum = 0;
    const segsHtml = (mo.members || []).map((mr) => {
      const w = Number(mr.combinedSharePct) || 0;
      if (!(w > 0)) return '';
      const clamped = Math.max(0, Math.min(100 - segSum, w));
      segSum += clamped;
      const tip = moScale
        ? mr.name + ' ' + mr.combinedSharePct.toFixed(1) + '% (G ' + fmtPoolX(mr.geminiUsedPct, moScale) + ' · C ' + fmtPoolX(mr.claudeUsedPct, moScale) + ')'
        : mr.name + ' ' + mr.combinedSharePct.toFixed(1) + '% (G ' + mr.geminiUsedPct + '% · C ' + mr.claudeUsedPct + '%)';
      return '<div class="quota-budget-seg" style="width:' + roundQuota1(clamped) + '%;background:' + esc(mr.color || 'var(--primary)') + '" title="' + esc(tip) + '"></div>';
    }).join('');

    const theadHtml =
      '<div class="mo-thead">' +
        '<span>' + esc(zh ? '家庭成员' : 'Member') + '</span>' +
        '<span class="is-num">' + esc(zh ? 'Gemini 累计' : 'Gemini') + '</span>' +
        '<span class="is-num">' + esc(zh ? 'Claude 累计' : 'Claude') + '</span>' +
        '<span class="is-num">' + esc(hasPlanSplit ? (zh ? '分摊 / 参考' : 'Split / Ref') : (zh ? '参考用量' : 'Ref usage')) + '</span>' +
        '<span class="is-num">' + esc(zh ? '真实占比' : 'True share') + '</span>' +
      '</div>';

    const rowsHtml = (mo.members || []).map((mr, idx) => {
      const hasAny = mr.rawScore > 0 || mr.geminiUsedPct > 0 || mr.claudeUsedPct > 0 || mr.usd > 0 || mr.tokens > 0 || mr.steps > 0;
      const shareStr = mr.rawScore > 0 && mr.combinedSharePct < 0.1
        ? '<0.1%'
        : mr.combinedSharePct.toFixed(1) + '%';
      const barPct = mr.rawScore > 0 ? Math.max(2, Math.min(100, mr.combinedSharePct)) : 0;
      const inactiveTag = !mr.active ? '<span class="ntag ntag-gray">' + esc(zh ? '已停用' : 'inactive') + '</span>' : '';
      const zeroTag = mr.isZeroQuota ? '<span class="ntag ntag-gray">' + esc(moScale ? '0x' : '0%') + '</span>' : '';

      const gMain = moScale ? fmtPoolX(mr.geminiUsedPct, moScale) : (mr.geminiUsedPct + '%');
      const gSub = mr.geminiUsedPct > 0
        ? (zh ? '占池 ' + mr.geminiSharePct + '%' : mr.geminiSharePct + '% of G')
        : '—';
      const gTip = moScale && mr.geminiUsedPct > 0
        ? (zh ? '累计消耗 ' + mr.geminiUsedPct + '%（折合 ' + gMain + '）' : 'Cumulative ' + mr.geminiUsedPct + '% (' + gMain + ')')
        : '';
      const cMain = moScale ? fmtPoolX(mr.claudeUsedPct, moScale) : (mr.claudeUsedPct + '%');
      const cSub = mr.claudeUsedPct > 0
        ? (zh ? '占池 ' + mr.claudeSharePct + '%' : mr.claudeSharePct + '% of C')
        : '—';
      const cTip = moScale && mr.claudeUsedPct > 0
        ? (zh ? '累计消耗 ' + mr.claudeUsedPct + '%（折合 ' + cMain + '）' : 'Cumulative ' + mr.claudeUsedPct + '% (' + cMain + ')')
        : '';

      const hasCompute = mr.usd > 0 || mr.tokens > 0 || mr.steps > 0;
      let metaMain = '—';
      let metaSub = zh ? '无消耗' : 'idle';
      if (mr.planCostShare !== null && mr.planCostShare > 0) {
        metaMain = fmtMoney(mr.planCostShare, adminMonthlyPlanCurrency);
        metaSub = hasCompute ? fmtUsd(mr.usd) + ' · ' + fmtTok(mr.tokens) : '—';
      } else if (hasCompute) {
        metaMain = fmtUsd(mr.usd);
        metaSub = fmtTok(mr.tokens) + ' · ' + mr.steps + (zh ? ' 轮' : ' st');
      }

      return '<div class="mo-mrow' + (hasAny ? '' : ' is-idle') + '">' +
        '<div class="mo-mcol-who">' +
          '<span class="mo-rank mono">' + (idx + 1) + '</span>' +
          '<span class="dot" style="width:8px;height:8px;background:' + esc(mr.color || 'var(--primary)') + ';flex-shrink:0"></span>' +
          '<span class="wk-snap-mname-txt">' + esc(mr.name) + '</span>' +
          inactiveTag + zeroTag +
        '</div>' +
        '<div class="mo-mcol-pool mono' + (mr.geminiUsedPct > 0 ? '' : ' is-zero') + '"' + (gTip ? ' title="' + esc(gTip) + '"' : '') + '>' +
          '<span class="mo-mob-lbl">Gemini</span>' +
          '<span class="mo-cell-main">' + esc(gMain) + '</span>' +
          '<span class="mo-cell-sub">' + esc(gSub) + '</span>' +
        '</div>' +
        '<div class="mo-mcol-pool mono' + (mr.claudeUsedPct > 0 ? ' is-claude' : ' is-zero') + '"' + (cTip ? ' title="' + esc(cTip) + '"' : '') + '>' +
          '<span class="mo-mob-lbl">Claude</span>' +
          '<span class="mo-cell-main">' + esc(cMain) + '</span>' +
          '<span class="mo-cell-sub">' + esc(cSub) + '</span>' +
        '</div>' +
        '<div class="mo-mcol-meta mono' + (hasCompute || (mr.planCostShare || 0) > 0 ? '' : ' is-zero') + '">' +
          '<span class="mo-mob-lbl">' + esc(hasPlanSplit ? (zh ? '分摊' : 'Split') : (zh ? '参考' : 'Ref')) + '</span>' +
          '<span class="mo-cell-main">' + esc(metaMain) + '</span>' +
          '<span class="mo-cell-sub">' + esc(metaSub) + '</span>' +
        '</div>' +
        '<div class="mo-mcol-share mono">' +
          '<strong class="mo-share-val">' + esc(shareStr) + '</strong>' +
          '<div class="mo-mini-track"><div class="mo-mini-fill" style="width:' + barPct + '%;background:' + esc(mr.color || 'var(--primary)') + '"></div></div>' +
        '</div>' +
      '</div>';
    }).join('');

    return '<div class="wk-snap-card mo-snap-card' + (mo.hasCurrent ? ' is-current' : '') + '">' +
      '<div class="wk-snap-card-head">' +
        '<div class="wk-snap-card-title-grp">' +
          '<span class="wk-snap-range mono">' + esc(cycleRangeTitle) + '</span>' +
          cycleBadge +
          statusBadge +
          fallbackBadge +
        '</div>' +
        summaryRightHtml +
      '</div>' +
      '<div class="quota-budget-track wk-snap-bar mo-ribbon-track">' + segsHtml + '</div>' +
      '<div class="mo-member-list">' + theadHtml + rowsHtml + '</div>' +
    '</div>';
  }).join('');
}

function renderWeeklySnapshotsPanel(opts = {}) {
  const viewTabsEl = document.getElementById('adminSnapshotsViewTabs');
  const tabsEl = document.getElementById('adminSnapshotsPoolTabs');
  const listEl = document.getElementById('adminSnapshotsList');
  const countEl = document.getElementById('adminSnapshotsCount');
  const headEl = document.getElementById('adminSnapshotsHeading');
  const introEl = document.getElementById('adminSnapshotsIntro');
  const weightBarEl = document.getElementById('adminMonthlyWeightBar');
  if (!listEl) return;

  const zh = lang === 'zh';
  const viewTabs = [
    { key: 'weekly', zh: '按周快照', en: 'Weekly' },
    { key: 'monthly', zh: '按月汇总', en: 'Monthly' },
  ];
  if (viewTabsEl) {
    viewTabsEl.innerHTML =
      '<span class="quota-scope-tabs" role="tablist">' +
        viewTabs.map((vt) =>
          '<button type="button" class="quota-scope-tab' + (adminSnapshotViewMode === vt.key ? ' is-active' : '') + '" data-snap-view="' + vt.key + '">' +
            esc(zh ? vt.zh : vt.en) +
          '</button>',
        ).join('') +
      '</span>';
  }

  const episodes = Array.isArray(adminQuotaHistory?.episodes) ? adminQuotaHistory.episodes : [];

  if (adminSnapshotViewMode === 'monthly') {
    if (headEl) headEl.textContent = zh ? '计费周期成员真实占比' : 'Billing cycle member true shares';
    if (introEl) {
      introEl.textContent = zh
        ? '按每月付费自然日归集各周快照，结合双池算力容量与稀缺权重折算每位成员在周期内的真实综合占比。'
        : 'Groups weekly snapshots by your monthly paid billing day into each member’s true combined share.';
    }
    if (tabsEl) tabsEl.style.display = 'none';
    renderMonthlySnapshotsView(episodes, opts);
    return;
  }

  if (headEl) headEl.textContent = t('snapshotsHead');
  if (introEl) introEl.textContent = t('snapshotsIntro');
  if (weightBarEl) weightBarEl.style.display = 'none';
  if (tabsEl) tabsEl.style.display = '';

  const filterTabs = [
    { key: 'all', zh: '双池总览', en: 'All pools' },
    { key: 'gemini', zh: 'Gemini 池', en: 'Gemini' },
    { key: 'thirdParty', zh: 'Claude 池', en: 'Claude' },
  ];
  if (tabsEl) {
    tabsEl.innerHTML =
      '<span class="quota-scope-tabs" role="tablist">' +
        filterTabs.map((ft) =>
          '<button type="button" class="quota-scope-tab' + (adminSnapshotPoolFilter === ft.key ? ' is-active' : '') + '" data-snap-pool="' + ft.key + '">' +
            esc(zh ? ft.zh : ft.en) +
          '</button>',
        ).join('') +
      '</span>';
  }

  if (countEl) {
    if (episodes.length > 0) {
      countEl.style.display = 'inline-flex';
      countEl.textContent = zh ? '共 ' + episodes.length + ' 周' : episodes.length + ' wk' + (episodes.length > 1 ? 's' : '');
    } else {
      countEl.style.display = 'none';
    }
  }

  if (!episodes.length) {
    listEl.innerHTML =
      '<div class="wk-snap-empty">' +
        esc(zh
          ? '暂无周用量快照。成员同步用量与订阅额度后，系统将在每周重置前自动记录并封存各池成员使用比例。'
          : 'No weekly usage snapshots yet. Per-pool member usage ratios are automatically captured before each weekly reset.') +
      '</div>';
    return;
  }

  const activeCount = (adminMembersCache || []).filter((m) => m && m.active).length;
  const poolDefs = adminSnapshotPoolFilter === 'all'
    ? [
        { key: 'gemini', zh: 'Gemini 周池', en: 'Gemini weekly' },
        { key: 'thirdParty', zh: 'Claude 周池', en: 'Claude weekly' },
      ]
    : [
        adminSnapshotPoolFilter === 'gemini'
          ? { key: 'gemini', zh: 'Gemini 周池', en: 'Gemini weekly' }
          : { key: 'thirdParty', zh: 'Claude 周池', en: 'Claude weekly' },
      ];

  listEl.innerHTML = episodes.map((ep) => {
    const rangeTxt = fmtSnapWindowRange(ep.windowStartMs, ep.windowEndMs, boardTzOffsetMin);
    const kindBadge = ep.isCurrent
      ? '<span class="ntag ntag-good">' + esc(zh ? '本周期 · 实时记录中' : 'Current · live') + '</span>'
      : ep.kind === 'snapshot'
        ? '<span class="ntag ntag-ver">' + esc(zh ? '已封存 · 重置前快照' : 'Sealed pre-reset') + '</span>'
        : '<span class="ntag ntag-gray">' + esc(zh ? '历史账单回溯' : '7d bucket history') + '</span>';
    const totUsd = Number(ep.total?.totalUsd || 0);
    const totUsdHtml = totUsd > 0 ? '<span class="mono wk-snap-tot-usd">' + esc(fmtUsd(totUsd)) + '</span>' : '';
    const canApply = activeCount >= 2 && Boolean(ep.total?.available || ep.pools?.gemini?.available || ep.pools?.thirdParty?.available);
    const applyBtnHtml = canApply
      ? '<button type="button" class="btn btn-sm wk-snap-apply-btn" data-snap-apply="' + esc(ep.id) + '">' +
          esc(zh ? '按此周反向分配 →' : 'Rebalance from week →') +
        '</button>'
      : '';

    const dualOrderIdx = new Map();
    if (adminSnapshotPoolFilter === 'all') {
      const rankMap = ep.total?.byMember || {};
      const allIds = new Set(Object.keys(rankMap));
      for (const pKey of ['gemini', 'thirdParty']) {
        for (const mr of ep.pools?.[pKey]?.members || []) {
          if (mr && mr.id) allIds.add(mr.id);
        }
      }
      const rankedIds = [...allIds].sort((a, b) => {
        const ra = rankMap[a] || {};
        const rb = rankMap[b] || {};
        const pctDiff = (Number(rb.poolUsedPct) || 0) - (Number(ra.poolUsedPct) || 0);
        if (Math.abs(pctDiff) > 1e-6) return pctDiff;
        const usdDiff = (Number(rb.usd) || 0) - (Number(ra.usd) || 0);
        if (Math.abs(usdDiff) > 1e-6) return usdDiff;
        return String(a).localeCompare(String(b));
      });
      rankedIds.forEach((id, idx) => dualOrderIdx.set(id, idx));
    }

    const poolsHtml = poolDefs.map((pd) => {
      const pObj = ep.pools?.[pd.key] || null;
      if (!pObj || !pObj.available) {
        return '<div class="wk-snap-pool-box is-empty">' +
          '<div class="wk-snap-pool-head-wrap">' +
            '<div class="wk-snap-pool-head">' +
              '<span class="wk-snap-pool-name">' + esc(zh ? pd.zh : pd.en) + '</span>' +
              '<span class="mono wk-snap-pool-quota">0%</span>' +
            '</div>' +
            '<div class="wk-snap-pool-sub mono"><span class="wk-snap-chip">' + esc(zh ? '该周无池消耗' : 'No pool usage') + '</span></div>' +
          '</div>' +
          '<div class="quota-budget-track wk-snap-bar"></div>' +
          '<div class="wk-snap-pool-empty-note">' + esc(zh ? '该周期无消耗记录' : 'No usage recorded') + '</div>' +
        '</div>';
      }
      const isRel = Boolean(pObj.isRelativeOnly);
      const segCount = Math.max(1, Math.floor(Number(pObj.segmentCount) || 1));
      const poolScale = resolvePlanPoolScale(pObj.planTier || ep.planTier || adminMasterPlanTier);
      const consumedPct = roundQuota1(Number(pObj.consumedPct) || 0);
      const remPct = pObj.remainingPct != null ? roundQuota1(Number(pObj.remainingPct)) : null;
      const totalCapPct = segCount * 100;
      let quotaHeadTxt = zh ? '7 天账单汇总' : '7d usage rollup';
      let quotaHeadTip = '';
      if (!isRel && remPct != null) {
        if (poolScale) {
          const usedX = fmtPoolX(consumedPct, poolScale);
          const capX = fmtPoolX(totalCapPct, poolScale);
          const remX = fmtPoolX(remPct, poolScale);
          quotaHeadTxt = segCount > 1
            ? (zh ? '已用 ' + usedX + ' / ' + capX + ' · ' + segCount + '轮' : 'Used ' + usedX + ' / ' + capX + ' · ' + segCount + '×')
            : (zh ? '已用 ' + usedX + ' / ' + capX + ' · 剩 ' + remX : 'Used ' + usedX + ' / ' + capX + ' · ' + remX + ' left');
          quotaHeadTip = segCount > 1
            ? (zh ? '本周含 ' + segCount + ' 轮重置累计 ' + consumedPct + '%（末轮剩 ' + remX + ' / ' + remPct + '%）' : segCount + ' resets total ' + consumedPct + '% (last pool ' + remX + ' / ' + remPct + '% left)')
            : (zh ? '已用 ' + consumedPct + '% · 剩 ' + remPct + '%' : 'Used ' + consumedPct + '% · ' + remPct + '% left');
        } else {
          quotaHeadTxt = segCount > 1
            ? (zh ? '已用 ' + consumedPct + '% / ' + totalCapPct + '% · ' + segCount + '轮' : 'Used ' + consumedPct + '% / ' + totalCapPct + '% · ' + segCount + '×')
            : (zh ? '已用 ' + consumedPct + '% · 剩 ' + remPct + '%' : 'Used ' + consumedPct + '% · ' + remPct + '% left');
        }
      }
      const subChips = [];
      if (Number(pObj.totalUsd) > 0) subChips.push(fmtUsd(pObj.totalUsd));
      if (Number(pObj.totalTokens) > 0) subChips.push(fmtTok(pObj.totalTokens));
      if (Number(pObj.totalSteps) > 0) subChips.push(pObj.totalSteps + (zh ? ' 轮' : ' steps'));
      const subHeadHtml = subChips.length > 0
        ? subChips.map((c) => '<span class="wk-snap-chip">' + esc(c) + '</span>').join('<span class="wk-snap-sep">·</span>')
        : '<span class="wk-snap-chip">' + esc(zh ? '暂无成员上报消耗' : 'No member usage synced') + '</span>';

      const rawList = Array.isArray(pObj.members) ? pObj.members.slice() : [];
      const mList = dualOrderIdx.size > 0
        ? rawList.sort((a, b) => {
            const ia = dualOrderIdx.has(a.id) ? dualOrderIdx.get(a.id) : 9999;
            const ib = dualOrderIdx.has(b.id) ? dualOrderIdx.get(b.id) : 9999;
            return ia - ib;
          })
        : rawList;

      let segSum = 0;
      const segsHtml = mList.map((mr) => {
        const rawPct = isRel ? (Number(mr.usageSharePct) || 0) : (Number(mr.poolUsedPct) || 0);
        if (!(rawPct > 0)) return '';
        const w = isRel ? rawPct : (rawPct / totalCapPct) * 100;
        const clamped = Math.max(0, Math.min(100 - segSum, w));
        segSum += clamped;
        const segTip = !isRel && poolScale
          ? mr.name + ' ' + fmtPoolX(rawPct, poolScale) + ' (' + roundQuota1(rawPct) + '%)'
          : mr.name + ' ' + roundQuota1(rawPct) + '%';
        return '<div class="quota-budget-seg" style="width:' + roundQuota1(clamped) + '%;background:' + esc(mr.color || 'var(--primary)') + '" title="' + esc(segTip) + '"></div>';
      }).join('');

      const rowsHtml = mList.map((mr) => {
        const usedPool = roundQuota1(Number(mr.poolUsedPct) || 0);
        const sharePct = roundQuota1(Number(mr.usageSharePct) || 0);
        const prevQ = mr.prevQuotaPct != null && Number.isFinite(Number(mr.prevQuotaPct)) ? roundQuota1(Number(mr.prevQuotaPct)) : null;
        const effQuotaPct = prevQ != null ? roundQuota1(prevQ * segCount) : null;
        const isOverPrev = !isRel && effQuotaPct != null && ((effQuotaPct === 0 && (usedPool > 0 || Number(mr.usd) > 0)) || (effQuotaPct > 0 && usedPool > effQuotaPct + 0.05));
        let primaryMetric;
        let primaryTip = '';
        if (!isRel) {
          if (poolScale) {
            const usedX = fmtPoolX(usedPool, poolScale);
            const quotaX = effQuotaPct != null ? fmtPoolX(effQuotaPct, poolScale) : null;
            primaryMetric = '<span class="wk-snap-pct' + (isOverPrev ? ' is-over' : '') + '">' + esc((zh ? '已用 ' : 'Used ') + usedX) +
              (quotaX != null ? '<span class="wk-snap-quota-ref"> / ' + esc(quotaX) + '</span>' : '') +
            '</span>';
            primaryTip = (zh ? '累计占池 ' : 'Pool ') + usedPool + '%' + (effQuotaPct != null ? ' / ' + effQuotaPct + '%' + (segCount > 1 ? ' (' + prevQ + '%×' + segCount + ')' : '') : '');
          } else {
            primaryMetric = '<span class="wk-snap-pct' + (isOverPrev ? ' is-over' : '') + '">' + esc((zh ? '占池 ' : 'Pool ') + usedPool + '%') +
              (effQuotaPct != null ? '<span class="wk-snap-quota-ref"> / ' + esc(effQuotaPct + '%') + '</span>' : '') +
            '</span>';
          }
        } else {
          const quotaLbl = effQuotaPct != null ? (poolScale ? fmtPoolX(effQuotaPct, poolScale) : effQuotaPct + '%') : null;
          primaryMetric = '<span class="wk-snap-pct">' + esc((zh ? '占比 ' : 'Share ') + sharePct + '%') +
            (quotaLbl != null ? '<span class="wk-snap-quota-ref"> / ' + esc(quotaLbl) + '</span>' : '') +
          '</span>';
        }
        const subLeftTxt = !isRel
          ? (zh ? '组内 ' + sharePct + '%' : 'Share ' + sharePct + '%')
          : (zh ? '参考账单' : '7d rollup');
        const detailParts = [];
        if (Number(mr.usd) > 0 || Number(mr.tokens) > 0 || Number(mr.steps) > 0) {
          detailParts.push(fmtUsd(mr.usd));
          detailParts.push(fmtTok(mr.tokens));
          detailParts.push(mr.steps + (zh ? ' 轮' : ' st'));
        } else {
          detailParts.push(zh ? '无消耗' : 'idle');
        }
        const inactiveTag = !mr.active ? '<span class="ntag ntag-gray">' + esc(zh ? '已停用' : 'inactive') + '</span>' : '';
        const zeroTag = prevQ === 0 ? '<span class="ntag ntag-gray">' + esc(poolScale ? '0x' : '0%') + '</span>' : '';
        return '<div class="wk-snap-mrow">' +
          '<div class="wk-snap-mrow-top">' +
            '<span class="wk-snap-mname">' +
              '<span class="dot" style="width:7px;height:7px;background:' + esc(mr.color || 'var(--primary)') + '"></span>' +
              '<span class="wk-snap-mname-txt">' + esc(mr.name) + '</span>' +
              inactiveTag + zeroTag +
            '</span>' +
            '<span class="wk-snap-primary mono"' + (primaryTip ? ' title="' + esc(primaryTip) + '"' : '') + '>' + primaryMetric + '</span>' +
          '</div>' +
          '<div class="wk-snap-mrow-sub mono">' +
            '<span class="wk-snap-sub-pct">' + esc(subLeftTxt) + '</span>' +
            '<span class="wk-snap-mdetail">' + esc(detailParts.join(' · ')) + '</span>' +
          '</div>' +
        '</div>';
      }).join('');

      return '<div class="wk-snap-pool-box">' +
        '<div class="wk-snap-pool-head-wrap">' +
          '<div class="wk-snap-pool-head">' +
            '<span class="wk-snap-pool-name">' + esc(zh ? pd.zh : pd.en) + '</span>' +
            '<span class="mono wk-snap-pool-quota"' + (quotaHeadTip ? ' title="' + esc(quotaHeadTip) + '"' : '') + '>' + esc(quotaHeadTxt) + '</span>' +
          '</div>' +
          '<div class="wk-snap-pool-sub mono">' + subHeadHtml + '</div>' +
        '</div>' +
        '<div class="quota-budget-track wk-snap-bar">' + segsHtml + '</div>' +
        '<div class="wk-snap-members">' + rowsHtml + '</div>' +
      '</div>';
    }).join('');

    return '<div class="wk-snap-card' + (ep.isCurrent ? ' is-current' : '') + '">' +
      '<div class="wk-snap-card-head">' +
        '<div class="wk-snap-card-title-grp">' +
          '<span class="wk-snap-range mono">' + esc(rangeTxt) + '</span>' +
          kindBadge +
          totUsdHtml +
        '</div>' +
        applyBtnHtml +
      '</div>' +
      '<div class="wk-snap-pools' + (poolDefs.length === 1 ? ' is-single' : '') + '">' + poolsHtml + '</div>' +
    '</div>';
  }).join('');
}

document.getElementById('adminSnapshotsViewTabs')?.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-snap-view]');
  if (!btn) return;
  const next = btn.getAttribute('data-snap-view') === 'monthly' ? 'monthly' : 'weekly';
  if (next !== adminSnapshotViewMode) {
    adminSnapshotViewMode = next;
    try { localStorage.setItem('agf_snap_view', next); } catch {}
    renderWeeklySnapshotsPanel();
  }
});

document.getElementById('adminMonthlyWeightBar')?.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-mo-preset]');
  if (!btn) return;
  const preset = btn.getAttribute('data-mo-preset') || '6';
  if (preset === 'weight_usd') {
    adminMonthlyGcMode = 'weight_usd';
    try { localStorage.setItem('agf_monthly_gc_mode', 'weight_usd'); } catch {}
  } else {
    const nextK = Number(preset);
    if (Number.isFinite(nextK) && nextK > 0) {
      adminMonthlyGcMode = 'ratio';
      adminMonthlyGcWeight = nextK;
      try {
        localStorage.setItem('agf_monthly_gc_mode', 'ratio');
        localStorage.setItem('agf_monthly_gc_k', String(nextK));
      } catch {}
    }
  }
  renderWeeklySnapshotsPanel();
});

document.getElementById('adminMonthlyWeightBar')?.addEventListener('input', (e) => {
  const kInp = e.target.closest('#monthlyCustomKInput');
  if (kInp) {
    const raw = Number(kInp.value);
    if (!Number.isFinite(raw) || raw < 0.1 || raw > 100) return;
    adminMonthlyGcMode = 'ratio';
    adminMonthlyGcWeight = Math.round(raw * 100) / 100;
    try {
      localStorage.setItem('agf_monthly_gc_mode', 'ratio');
      localStorage.setItem('agf_monthly_gc_k', String(adminMonthlyGcWeight));
    } catch {}
    renderWeeklySnapshotsPanel({ preserveInput: true });
    return;
  }
  const dayInp = e.target.closest('#monthlyBillingDayInput');
  if (dayInp) {
    const rawDay = Math.floor(Number(dayInp.value));
    if (!Number.isFinite(rawDay) || rawDay < 1 || rawDay > 31) return;
    adminBillingResetDay = rawDay;
    renderWeeklySnapshotsPanel({ preserveInput: true });
    const statusEl = document.getElementById('monthlyBillingDayStatus');
    if (statusEl) statusEl.textContent = lang === 'zh' ? '保存中…' : 'Saving…';
    clearTimeout(adminBillingDaySaveTimer);
    adminBillingDaySaveTimer = setTimeout(async () => {
      if (!hasAdminAuth()) return;
      try {
        await adminReq('/api/admin/settings', {
          method: 'PATCH',
          body: JSON.stringify({ cycleResetDay: rawDay }),
        });
        const stEl = document.getElementById('monthlyBillingDayStatus');
        if (stEl) {
          stEl.textContent = lang === 'zh' ? '✓ 已保存' : '✓ Saved';
          setTimeout(() => {
            if (stEl.isConnected) stEl.textContent = '';
          }, 1800);
        }
        await fetchBoard({ silent: true });
      } catch (err) {
        const stEl = document.getElementById('monthlyBillingDayStatus');
        if (stEl) stEl.textContent = '';
        showToast(err.message || (lang === 'zh' ? '保存账单日失败' : 'Failed to save billing day'), 'err');
      }
    }, 450);
  }
});

document.getElementById('adminSnapshotsPoolTabs')?.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-snap-pool]');
  if (!btn) return;
  const next = btn.getAttribute('data-snap-pool') || 'all';
  if (next !== adminSnapshotPoolFilter) {
    adminSnapshotPoolFilter = next;
    renderWeeklySnapshotsPanel();
  }
});

document.getElementById('adminSnapshotsList')?.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-snap-apply]');
  if (!btn) return;
  const epId = btn.getAttribute('data-snap-apply');
  const episodes = Array.isArray(adminQuotaHistory?.episodes) ? adminQuotaHistory.episodes : [];
  const ep = episodes.find((x) => x.id === epId);
  if (!ep) return;
  const active = getBatchActiveMembers();
  if (active.length < 2) return;

  const targetScope = adminSnapshotPoolFilter === 'all' ? 'total' : adminSnapshotPoolFilter;
  batchQuotaScope = targetScope;
  initAllBatchDrafts();
  batchQuotaOpen = true;

  const rangeLabel = fmtSnapWindowRange(ep.windowStartMs, ep.windowEndMs, boardTzOffsetMin);
  applyInverseHistoryToBatchDraft({
    active,
    targetScope,
    histData: ep,
    labelZh: rangeLabel,
    labelEn: rangeLabel,
    fromSnapshotCard: true,
  });

  activateAdminTab('members');
  renderAdminQuotaSummaryBar();
  requestAnimationFrame(() => {
    document.getElementById('adminQuotaSummaryBar')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });
});

function renderMasterQuotaPanel(data) {
  // Master Subscription Quota panel
  const mq = data.masterSubscriptionQuota || null;
  panelQuota = mq;
  const mqView = document.getElementById('adminMasterQuotaView');
  const clearMqBtn = document.getElementById('clearMasterQuotaBtn');
  const floorDetails = document.getElementById('cycleFloorDetails');
  const floorInput = document.getElementById('cycleFloorAt');
  const floors = data.quotaCycleFloors || {};
  const tzMin = Number.isFinite(Number(data?.settings?.timezoneOffsetMin)) ? Number(data.settings.timezoneOffsetMin) : boardTzOffsetMin;
  const fmtFloorShort = (ms) => {
    if (!ms) return '';
    const d = new Date(Number(ms) + tzMin * 60_000);
    if (Number.isNaN(d.getTime())) return '';
    const p = (n) => String(n).padStart(2, '0');
    return p(d.getUTCMonth() + 1) + '/' + p(d.getUTCDate()) + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
  };
  if (clearMqBtn) clearMqBtn.style.display = mq && mq.configured ? 'inline-flex' : 'none';
  if (floorDetails) floorDetails.style.display = mq && mq.configured ? 'block' : 'none';
  if (floorInput) {
    const prevTz = floorInput.getAttribute('data-tz-min');
    if (!floorInput.value || (prevTz !== null && Number(prevTz) !== tzMin)) {
      const dNow = new Date(Date.now() + tzMin * 60_000);
      const p = (n) => String(n).padStart(2, '0');
      floorInput.value = dNow.getUTCFullYear() + '-' + p(dNow.getUTCMonth() + 1) + '-' + p(dNow.getUTCDate()) + 'T' + p(dNow.getUTCHours()) + ':' + p(dNow.getUTCMinutes());
    }
    floorInput.setAttribute('data-tz-min', String(tzMin));
  }
  if (mqView) {
    if (!mq || !mq.configured) {
      mqView.innerHTML =
        '<div style="padding:12px;border-radius:var(--r-md);background:var(--canvas-soft);border:1px dashed var(--hairline-strong);font-size:12px;color:var(--muted);margin-bottom:12px">' +
          (lang === 'zh'
            ? '尚未收到订阅额度快照。主号或任一已核验成员同步一次后会自动显示，或运行下方命令立即刷新。'
            : 'No subscription quota synced yet. It appears automatically after any verified member syncs, or run the command below to refresh now.') +
        '</div>';
    } else {
      const g = mq.gemini || {};
      const tp = mq.thirdParty || {};
      const gaugeCard = (key, title, pct, resetAt, resetMs, floorAt = null) => {
        const info = quotaWindowInfo(mq, key);
        const hasVal = pct !== null && pct !== undefined;
        const cls = mqHealthCls(pct);
        const cd = fmtResetCountdown(resetMs);
        const resetTxt = cd
          ? (lang === 'zh' ? cd + ' 后重置' : 'resets in ' + cd)
          : (hasVal && pct === 100 ? (lang === 'zh' ? '满额待触发' : 'Full / ready') : '—');
        const tip = fmtBoardTime(resetAt, tzMin);
        const floorLine = floorAt
          ? '<div class="mq-window-info mono" style="margin-top:4px;display:flex;align-items:center;justify-content:space-between;gap:6px">' +
              '<span>' + esc((lang === 'zh' ? '本轮起算 ' : 'Split from ') + fmtFloorShort(floorAt)) + '</span>' +
              '<button type="button" class="link-btn" data-clear-floor="' + esc(key) + '" style="font-size:11px;padding:0">' + esc(lang === 'zh' ? '恢复' : 'Reset') + '</button>' +
            '</div>'
          : '';
        return '<div class="mq-gauge-card" title="' + esc(tip) + '">' +
          '<div class="mq-gauge-head"><span>' + esc(title) + '</span><span class="mono">' + esc(resetTxt) + '</span></div>' +
          '<div class="mq-gauge-val mono ' + cls + '">' + (hasVal ? esc(pct + '%') : '—') + '</div>' +
          '<div class="mq-track" style="height:5px"><div class="mq-fill ' + cls + '" style="width:' + (hasVal ? Math.max(0, Math.min(100, Number(pct))) : 0) + '%"></div></div>' +
          (hasVal ? '<div class="mq-window-info' + (info.warn ? ' warn' : '') + '" title="' + esc(info.time) + '">' + esc(info.text) + '</div>' : '') +
          floorLine +
        '</div>';
      };
      const contribNames = Array.isArray(mq.contributors) ? mq.contributors.map((c) => c.name).filter(Boolean) : [];
      const contribTag =
        mq.syncMode === 'collaborative' && contribNames.length
          ? '<span class="ntag ntag-good">' + esc((lang === 'zh' ? '成员协同：' : 'Via members: ') + contribNames.join(' / ')) + '</span>'
          : mq.syncMode === 'reconciled' && contribNames.length > 1
            ? '<span class="ntag ntag-good">' + esc((lang === 'zh' ? '多源综合校准：' : 'Reconciled: ') + contribNames.join(' + ')) + '</span>'
            : '';
      mqView.innerHTML =
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;font-size:12px;flex-wrap:wrap">' +
          '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">' +
            '<span class="mq-tier-pill">' + esc(quotaTierLabel(mq)) + '</span>' +
            (mq.planTierReference ? '<span class="muted">' + esc(quotaTierReference(mq)) + '</span>' : '') +
            (mq.accountLabel ? '<span class="mono" style="color:var(--ink);font-weight:500">' + esc(mq.accountLabel) + '</span>' : '') +
            contribTag +
          '</div>' +
          '<span class="mono" style="font-size:11px;color:' + (mq.stale ? 'var(--warn)' : 'var(--muted)') + '">' +
            esc((mq.source || 'sync') + ' · ' + fmtAgo(mq.observedAt || mq.updatedAt)) +
          '</span>' +
        '</div>' +
        '<div class="mq-admin-grid">' +
          gaugeCard('gemini-5h', 'Gemini · 5h', g.fiveHourPct, g.fiveHourResetAt, g.fiveHourResetInMs) +
          gaugeCard('gemini-weekly', lang === 'zh' ? 'Gemini · 每周' : 'Gemini · Weekly', g.weeklyPct, g.weeklyResetAt, g.weeklyResetInMs, floors.gemini || null) +
          gaugeCard('3p-5h', 'Claude · 5h', tp.fiveHourPct, tp.fiveHourResetAt, tp.fiveHourResetInMs) +
          gaugeCard('3p-weekly', lang === 'zh' ? 'Claude · 每周' : 'Claude · Weekly', tp.weeklyPct, tp.weeklyResetAt, tp.weeklyResetInMs, floors.thirdParty || null) +
        '</div>';
    }
  }
}

let quotaRefreshTimer;
let quotaRefreshState;
let panelQuota;
function watchingQuotaPanel() {
  return currentAdminTab === 'master' && hasAdminAuth() && document.getElementById('adminOverlay')?.classList.contains('open');
}
function updateOpenQuotaPanel(board) {
  if (!watchingQuotaPanel() || !['expired', 'failed'].includes(quotaRefreshState?.state)) return;
  const mq = board.masterSubscriptionQuota;
  if (!mq?.configured) return;
  const before = quotaReadings(panelQuota);
  const newer = quotaReadings(mq).some((w, i) => w.usable &&
    (w.observedAt > (before[i].observedAt || 0) || (w.observedAt === before[i].observedAt && !before[i].usable)));
  if (!newer) return;
  const pools = board.summary?.subscriptionPools;
  renderMasterQuotaPanel({
    masterSubscriptionQuota: mq,
    quotaCycleFloors: { gemini: pools?.gemini?.cycleFloorAt, thirdParty: pools?.thirdParty?.cycleFloorAt },
  });
  showQuotaRefresh(quotaRefreshState);
}
function showQuotaRefresh(state) {
  clearTimeout(quotaRefreshTimer);
  quotaRefreshState = state || {};
  const box = document.getElementById('quotaRefreshState');
  const btn = document.getElementById('requestQuotaRefreshBtn');
  if (!box || !btn) return;
  const zh = lang === 'zh';
  const stage = state?.state;
  const waiting = stage === 'pending' || stage === 'running';
  btn.disabled = waiting;
  box.className = stage === 'failed' || stage === 'expired' ? 'warn' : stage === 'captured' ? 'done' : '';
  const status = {
    pending: zh ? '等待主号设备同步' : 'Waiting for the manager device to sync',
    running: zh ? '主号设备正在核对账号并查询额度' : 'Verifying the account and checking quota',
    captured: zh ? '已收到新的额度数据' : 'New quota received',
    expired: zh ? '请求已过期。请确认主号电脑在线后重试。' : 'Request expired. Check the manager device and try again.',
  };
  const reason = state?.reason || '';
  let message = status[stage] || '';
  if (stage === 'failed') {
    if (reason === 'agy-not-found') message = zh ? '未找到 agy，请检查 IDE 安装及 AGY_BIN 路径。' : 'Check the IDE installation and AGY_BIN path.';
    else if (reason === 'no-cli-login') message = zh ? '请在主号电脑上运行 agy-family login 登录。' : 'Run agy-family login on the manager device.';
    else if (reason === 'profile-expired') message = zh ? '主号独立授权已过期，请在主号电脑上运行 agy-family login 重新授权。' : 'The saved sign-in expired. Run agy-family login on the manager device.';
    else if (reason === 'profile-unavailable') message = zh ? '暂时无法读取主号独立授权，请在主号电脑上检查 agy-family login --status。' : 'Check agy-family login --status on the manager device.';
    else if (reason === 'rate-limited') message = zh ? '请求过于频繁，请稍后重试。' : 'Too many requests. Try again later.';
    else if (reason === 'empty-quota' || reason === 'no-new-data') message = zh ? '未收到有效的新读数，已保留之前的额度和时间。' : 'No new readings. Previous values and timestamps were retained.';
    else if (reason === 'upload-failed') message = zh ? '已查询额度，但未能上传。请检查主号绑定和看板连接。' : 'Upload failed. Check the manager binding and board connection.';
    else if (['email-unknown','account-mismatch','account-changed'].includes(reason)) message = zh ? '请核对主号绑定。想保留当前登录，可在主号电脑上运行 agy-family login 单独授权主号。' : 'Check the binding. To keep the current session, run agy-family login on the manager device and choose the bound account.';
    else if (['subscription-required','forbidden'].includes(reason)) message = zh ? 'Google 未确认额度权限。请在官方客户端核对套餐。' : 'Check the subscription in Antigravity. Google denied quota access.';
    else if (['unknown-version','old-version','identity-unsupported'].includes(reason)) message = zh ? '请更新 IDE 或使用 agy 1.5.28 及以上版本。' : 'Update the IDE or use agy 1.5.28 or later.';
    else message = zh ? '未能更新，请在主号设备上检查额度。' : 'Refresh failed. Check quota on the manager device.';
    message += ' (' + reason + ')';
  }
  const readings = quotaReadings(panelQuota);
  const hasNewerReading = readings.some(w => w.usable && w.observedAt > state?.updatedAt &&
    panelQuota.windowVerified?.[w.id] === true && panelQuota.windowSource?.[w.id] !== 'manual');
  if ((stage === 'expired' || stage === 'failed') && hasNewerReading) {
    const missing = readings.filter(w => !w.usable).map(w => w.label);
    const result = stage === 'expired' ? (zh ? '已过期' : 'expired') : (zh ? '失败' : 'failed');
    box.className = missing.length ? 'warn' : '';
    box.textContent = (zh ? '历史刷新请求' : 'Previous refresh ') + result + ' · ' + fmtAgo(state.updatedAt) +
      (reason ? ' (' + reason + ')' : '') + (zh ? '，随后已收到核验读数。' : '. Verified readings arrived later.') +
      (missing.length ? (zh ? '仍待核验 ' : ' Still pending for ') + missing.join(zh ? '、' : ', ') : '');
  } else {
    box.textContent = message ? message + ' · ' + fmtAgo(state.updatedAt) : '';
  }
  if (waiting && watchingQuotaPanel()) {
    quotaRefreshTimer = setTimeout(async () => {
      if (!watchingQuotaPanel()) return;
      try {
        const next = await adminReq('/api/admin/master-quota/refresh');
        if (quotaRefreshState !== state || !watchingQuotaPanel()) return;
        showQuotaRefresh(next);
        if (['captured', 'expired', 'failed'].includes(next.state)) {
          const data = await adminReq('/api/admin/overview');
          if (quotaRefreshState !== next || !watchingQuotaPanel()) return;
          renderMasterQuotaPanel(data);
          showQuotaRefresh(data.quotaRefresh || next);
          await fetchBoard({silent:true});
        }
      } catch {
        btn.disabled = false;
        box.textContent = zh ? '无法获取刷新进度，请重试。' : 'Could not check the refresh. Please retry.';
      }
    }, stage === 'running' ? 3000 : 8000);
  }
}
document.getElementById('requestQuotaRefreshBtn')?.addEventListener('click', async (event) => {
  const btn = event.currentTarget;
  btn.disabled = true;
  try {
    const state = await adminReq('/api/admin/master-quota/refresh', {method:'POST', body:JSON.stringify({action:'request'})});
    if (hasAdminAuth()) showQuotaRefresh(state);
  } catch {
    btn.disabled = false;
    showToast(lang === 'zh' ? '未能请求刷新，请重试' : 'Refresh request failed', 'err');
  }
});

document.getElementById('copyMasterCmdBtn')?.addEventListener('click', async () => {
  const txt = document.getElementById('masterCliCmd')?.textContent?.trim() || 'agy-family sync --refresh-quota';
  try {
    await copyText(txt);
    showToast(lang === 'zh' ? '已复制立即同步命令，在终端粘贴执行即可刷新' : 'Sync command copied');
  } catch {}
});

document.getElementById('clearMasterQuotaBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('clearMasterQuotaBtn');
  const ok = await showConfirmDialog({
    title: lang === 'zh' ? '清除订阅额度记录' : 'Clear subscription quota',
    message: lang === 'zh' ? '确认清除已同步的家庭组主号及协同订阅额度快照？清除后将在下一次对话重新捕获。' : 'Clear synced subscription quota snapshots? They will be re-captured on the next turn.',
    confirmText: lang === 'zh' ? '确认清除' : 'Clear',
  });
  if (!ok) return;
  await withBtnLoading(btn, async () => {
    await adminReq('/api/admin/master-quota', { method: 'DELETE' });
    showToast(lang === 'zh' ? '已清除主号订阅额度记录' : 'Cleared');
    await loadAdmin();
    await fetchBoard({ silent: true });
  });
});

async function submitCycleFloorUpdate(btn, pool, floorAt) {
  await withBtnLoading(btn, async () => {
    try {
      await adminReq('/api/admin/quota/cycle-floor', {
        method: 'POST',
        body: JSON.stringify({ pool, floorAt }),
      });
      showToast(
        floorAt === null
          ? (lang === 'zh' ? '已恢复默认周期起算时间' : 'Restored default cycle start')
          : (lang === 'zh' ? '已更新本轮周池起算时间（历史用量已保留）' : 'Cycle start floor updated (history preserved)'),
      );
      await loadAdmin();
      await fetchBoard({ silent: true });
    } catch (err) {
      showToast(err.message || (lang === 'zh' ? '更新失败' : 'Update failed'), 'err');
    }
  });
}

document.getElementById('adminMasterQuotaView')?.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-clear-floor]');
  if (!btn) return;
  const pool = btn.getAttribute('data-clear-floor') || '';
  if (!pool) return;
  await submitCycleFloorUpdate(btn, pool, null);
});

document.getElementById('saveCycleFloorBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('saveCycleFloorBtn');
  const pool = document.getElementById('cycleFloorPool')?.value || 'gemini-weekly';
  const inputEl = document.getElementById('cycleFloorAt');
  const raw = inputEl?.value?.trim() || '';
  if (!raw) {
    showToast(lang === 'zh' ? '请选择起算时间' : 'Pick a start time first', 'err');
    return;
  }
  const dtM = raw.match(/^(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2})(?::(\\d{2}))?$/);
  const elTzMin = Number(inputEl?.getAttribute('data-tz-min'));
  const tzOffMs = (Number.isFinite(elTzMin) ? elTzMin : boardTzOffsetMin) * 60_000;
  const parsedTs = dtM
    ? Date.UTC(Number(dtM[1]), Number(dtM[2]) - 1, Number(dtM[3]), Number(dtM[4]), Number(dtM[5]), Number(dtM[6] || 0)) - tzOffMs
    : new Date(raw).getTime();
  if (!Number.isFinite(parsedTs) || parsedTs <= 0) {
    showToast(lang === 'zh' ? '起算时间格式无效' : 'Invalid start datetime', 'err');
    return;
  }
  await submitCycleFloorUpdate(btn, pool, parsedTs);
});

document.getElementById('setCycleFloorNowBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('setCycleFloorNowBtn');
  const pool = document.getElementById('cycleFloorPool')?.value || 'gemini-weekly';
  await submitCycleFloorUpdate(btn, pool, 'now');
});

document.getElementById('clearCycleFloorBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('clearCycleFloorBtn');
  const pool = document.getElementById('cycleFloorPool')?.value || 'gemini-weekly';
  await submitCycleFloorUpdate(btn, pool, null);
});

document.getElementById('adminIntegrityList').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-del-int]');
  if (!btn) return;
  const id = btn.getAttribute('data-del-int');
  await withBtnLoading(btn, async () => {
    await adminReq('/api/admin/integrity/' + encodeURIComponent(id), { method: 'DELETE' });
    await loadAdmin();
    await fetchBoard({ silent: true });
  });
});

document.getElementById('clearIntegrityBtn').addEventListener('click', async () => {
  const btn = document.getElementById('clearIntegrityBtn');
  const ok = await showConfirmDialog({
    title: lang === 'zh' ? '清空防篡改审计记录' : 'Clear integrity audit log',
    message: lang === 'zh' ? '确认清空全部防篡改审计与离线巡检历史记录？此操作不可撤销。' : 'Clear all integrity audit events? This cannot be undone.',
    confirmText: lang === 'zh' ? '确认清空' : 'Clear all',
  });
  if (!ok) return;
  await withBtnLoading(btn, async () => {
    await adminReq('/api/admin/integrity/clear', { method: 'POST' });
    await loadAdmin();
    await fetchBoard({ silent: true });
  });
});

document.getElementById('checkOfflineBtn').addEventListener('click', async () => {
  const btn = document.getElementById('checkOfflineBtn');
  await withBtnLoading(btn, async () => {
    const res = await adminReq('/api/admin/check-offline', { method: 'POST' });
    const msg = document.getElementById('offlineCheckMsg');
    if (!res.offlineCount) {
      msg.style.color = 'var(--good)';
      msg.textContent = lang === 'zh' ? '全员在线（均在 ' + res.thresholdHours + 'h 阈值内）' : 'All members online within ' + res.thresholdHours + 'h';
    } else {
      msg.style.color = 'var(--warn)';
      const names = (res.offlineMembers || []).map((m) => m.name + '(' + m.offlineHours + 'h)').join('、');
      msg.textContent = lang === 'zh'
        ? '发现 ' + res.offlineCount + ' 人离线：' + names + (res.alertedMembers?.length ? '（已发送提醒）' : '（今日已提醒过）')
        : res.offlineCount + ' offline: ' + names;
    }
    await loadAdmin();
  });
});
`;
