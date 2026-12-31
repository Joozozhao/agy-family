// Confirm dialog, custom selects, auto-refresh timer, date-range calendar popover, and boot wiring.

export const SCRIPT_CONTROLS = `// --- Unified Custom Select Popover & Confirm Dialog Engine ---
let activeCustomSelect = null;
let activeCustomBtn = null;
let activeCustomFocusIdx = -1;
let confirmResolver = null;
let confirmHasOption = false;

function syncModalScrollLock() {
  const anyOpen = Boolean(document.querySelector('#adminOverlay.open, #guideOverlay.open, #upgradeOverlay.open, #confirmOverlay.open'));
  document.documentElement.classList.toggle('modal-open', anyOpen);
  document.body.classList.toggle('modal-open', anyOpen);
}

function resolveConfirmDialog(val) {
  const ov = document.getElementById('confirmOverlay');
  if (ov) ov.classList.remove('open');
  const chk = document.getElementById('confirmOptCheck');
  const checked = Boolean(chk && chk.checked);
  const optWrap = document.getElementById('confirmOptWrap');
  if (optWrap) optWrap.style.display = 'none';
  if (chk) chk.checked = false;
  syncModalScrollLock();
  if (confirmResolver) {
    const fn = confirmResolver;
    const withOpt = confirmHasOption;
    confirmResolver = null;
    confirmHasOption = false;
    fn(withOpt ? { confirmed: Boolean(val), checked: Boolean(val) && checked } : Boolean(val));
  }
}

function showConfirmDialog(opts) {
  if (confirmResolver) resolveConfirmDialog(false);
  const ov = document.getElementById('confirmOverlay');
  const hasOption = Boolean(opts && opts.checkboxLabel);
  if (!ov) return Promise.resolve(hasOption ? { confirmed: false, checked: false } : false);
  closeCustomSelect();
  const titleEl = document.getElementById('confirmTitle');
  const msgEl = document.getElementById('confirmMsg');
  const optWrap = document.getElementById('confirmOptWrap');
  const optChk = document.getElementById('confirmOptCheck');
  const optLbl = document.getElementById('confirmOptLabel');
  const okBtn = document.getElementById('confirmOkBtn');
  const cancelBtn = document.getElementById('confirmCancelBtn');
  if (titleEl) titleEl.textContent = (opts && opts.title) || (lang === 'zh' ? '确认操作' : 'Confirm action');
  if (msgEl) msgEl.textContent = (opts && opts.message) || '';
  if (optWrap && optChk && optLbl) {
    if (hasOption) {
      optLbl.textContent = opts.checkboxLabel;
      optChk.checked = Boolean(opts.checkboxDefault);
      optWrap.style.display = 'flex';
    } else {
      optWrap.style.display = 'none';
      optChk.checked = false;
    }
  }
  if (okBtn) okBtn.textContent = (opts && opts.confirmText) || (lang === 'zh' ? '确认' : 'Confirm');
  if (cancelBtn) cancelBtn.textContent = (opts && opts.cancelText) || (lang === 'zh' ? '取消' : 'Cancel');
  ov.classList.add('open');
  syncModalScrollLock();
  setTimeout(() => okBtn?.focus(), 20);
  confirmHasOption = hasOption;
  return new Promise((resolve) => {
    confirmResolver = resolve;
  });
}

document.getElementById('confirmCancelBtn')?.addEventListener('click', () => resolveConfirmDialog(false));
document.getElementById('confirmOkBtn')?.addEventListener('click', () => resolveConfirmDialog(true));
document.getElementById('confirmOverlay')?.addEventListener('click', (e) => {
  if (e.target === e.currentTarget) resolveConfirmDialog(false);
});

function closeCustomSelect(returnFocus) {
  const menu = document.getElementById('agfSelectMenu');
  if (menu) {
    menu.classList.remove('open', 'is-compact');
    menu.setAttribute('aria-hidden', 'true');
    menu.innerHTML = '';
  }
  if (activeCustomBtn) {
    activeCustomBtn.classList.remove('open');
    activeCustomBtn.setAttribute('aria-expanded', 'false');
    if (returnFocus) activeCustomBtn.focus();
  }
  activeCustomSelect = null;
  activeCustomBtn = null;
  activeCustomFocusIdx = -1;
}

function updateCustomSelectTrigger(sel) {
  if (!sel || !sel._cselectBtn) return;
  const btn = sel._cselectBtn;
  const lbl = btn.querySelector('.cselect-label');
  const opt = sel.options[sel.selectedIndex] || sel.options[0];
  if (lbl) lbl.textContent = opt ? opt.textContent : '';
  if (sel.title) btn.title = sel.title;
  const ariaLbl = sel.getAttribute('aria-label');
  if (ariaLbl) btn.setAttribute('aria-label', ariaLbl);
}

function setMenuFocusIndex(idx) {
  const menu = document.getElementById('agfSelectMenu');
  if (!menu) return;
  const items = Array.from(menu.querySelectorAll('.cselect-opt'));
  if (!items.length) return;
  const clamped = ((idx % items.length) + items.length) % items.length;
  activeCustomFocusIdx = clamped;
  items.forEach((el, i) => el.classList.toggle('is-focused', i === clamped));
  items[clamped]?.scrollIntoView({ block: 'nearest' });
}

function openCustomSelect(sel, btn) {
  const menu = document.getElementById('agfSelectMenu');
  if (!menu || !sel || !btn) return;
  if (activeCustomSelect === sel && menu.classList.contains('open')) {
    closeCustomSelect(false);
    return;
  }
  if (typeof closeRangePopover === 'function') closeRangePopover();
  if (typeof closeMinClientVerMenu === 'function') closeMinClientVerMenu(false);
  closeCustomSelect(false);

  const isCompact = sel.getAttribute('data-compact') === 'true';
  const checkSvg = '<svg class="cselect-check" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.2 8.4L6.4 11.6L12.8 4.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  menu.classList.toggle('is-compact', isCompact);
  const opts = Array.from(sel.options);
  menu.innerHTML = opts.map((o, idx) => {
    const selected = idx === sel.selectedIndex;
    return '<button type="button" class="cselect-opt' + (selected ? ' is-selected' : '') + '" role="option" aria-selected="' + (selected ? 'true' : 'false') + '" data-idx="' + idx + '">' +
      '<span class="cselect-opt-text">' + esc(o.textContent || '') + '</span>' + checkSvg +
    '</button>';
  }).join('');

  activeCustomSelect = sel;
  activeCustomBtn = btn;
  activeCustomFocusIdx = Math.max(0, sel.selectedIndex);
  btn.classList.add('open');
  btn.setAttribute('aria-expanded', 'true');
  menu.setAttribute('aria-hidden', 'false');

  // Position menu cleanly within viewport, flipping upward if near bottom
  menu.style.visibility = 'hidden';
  menu.classList.add('open');
  const rect = btn.getBoundingClientRect();
  const minW = Math.max(Math.round(rect.width), isCompact ? 112 : 168);
  menu.style.minWidth = minW + 'px';
  menu.style.maxWidth = Math.max(minW, Math.min(440, window.innerWidth - 16)) + 'px';
  const mRect = menu.getBoundingClientRect();
  const spaceBelow = window.innerHeight - rect.bottom - 10;
  const spaceAbove = rect.top - 10;
  let top = rect.bottom + 5;
  if (spaceBelow < mRect.height && spaceAbove > spaceBelow) {
    top = Math.max(8, rect.top - mRect.height - 5);
  }
  let left = rect.left;
  if (left + mRect.width > window.innerWidth - 8) {
    left = Math.max(8, window.innerWidth - mRect.width - 8);
  }
  menu.style.top = Math.round(top) + 'px';
  menu.style.left = Math.round(left) + 'px';
  menu.style.visibility = '';
  setMenuFocusIndex(activeCustomFocusIdx);
}

function enhanceCustomSelect(sel) {
  if (!sel || sel.tagName !== 'SELECT') return;
  if (sel._cselectBtn && sel._cselectBtn.isConnected) {
    updateCustomSelectTrigger(sel);
    return;
  }
  const isCompact = sel.getAttribute('data-compact') === 'true';
  sel.classList.add('cselect-native');
  sel.setAttribute('tabindex', '-1');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'cselect-trigger' + (isCompact ? ' is-compact' : '');
  btn.setAttribute('aria-haspopup', 'listbox');
  btn.setAttribute('aria-expanded', 'false');
  const chevSize = isCompact ? 10 : 12;
  btn.innerHTML =
    '<span class="cselect-label"></span>' +
    '<svg class="cselect-chev" width="' + chevSize + '" height="' + chevSize + '" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      '<path d="M4.2 6.2L8 10L11.8 6.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' +
    '</svg>';
  sel.insertAdjacentElement('afterend', btn);
  sel._cselectBtn = btn;
  updateCustomSelectTrigger(sel);

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    openCustomSelect(sel, btn);
  });
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      if (activeCustomSelect !== sel) {
        openCustomSelect(sel, btn);
      } else if (e.key === 'ArrowDown') {
        setMenuFocusIndex(activeCustomFocusIdx + 1);
      } else if (e.key === 'ArrowUp') {
        setMenuFocusIndex(activeCustomFocusIdx - 1);
      } else if (activeCustomFocusIdx >= 0) {
        const picked = sel.options[activeCustomFocusIdx];
        if (picked) {
          sel.value = picked.value;
          updateCustomSelectTrigger(sel);
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        }
        closeCustomSelect(true);
      }
    }
  });
  sel.addEventListener('change', () => updateCustomSelectTrigger(sel));
}

function syncCustomSelects(root) {
  const scope = root || document;
  scope.querySelectorAll('select').forEach((s) => enhanceCustomSelect(s));
}

document.getElementById('agfSelectMenu')?.addEventListener('click', (e) => {
  e.stopPropagation();
  const optBtn = e.target.closest('.cselect-opt');
  if (!optBtn || !activeCustomSelect) return;
  const idx = Number(optBtn.getAttribute('data-idx'));
  const opt = activeCustomSelect.options[idx];
  if (opt) {
    const changed = activeCustomSelect.value !== opt.value;
    activeCustomSelect.value = opt.value;
    updateCustomSelectTrigger(activeCustomSelect);
    if (changed) activeCustomSelect.dispatchEvent(new Event('change', { bubbles: true }));
  }
  closeCustomSelect(true);
});

window.addEventListener('resize', () => {
  closeCustomSelect(false);
  closeMinClientVerMenu(false);
});
document.getElementById('adminContent')?.addEventListener('scroll', () => {
  closeCustomSelect(false);
  closeMinClientVerMenu(false);
}, { passive: true });

// --- Searchable Minimum Client Version Combobox ---
let minVerMenuOpen = false;
let minVerMenuOptions = [];
let minVerFocusIdx = -1;

function getMinVerServerLatest() {
  return String(adminServerVersion || boardServerVersion || DEFAULT_SERVER_VERSION).replace(/^v/i, '').trim();
}

function normalizeMinVerDraft(raw) {
  const s = String(raw || '').trim();
  if (!s) return { kind: 'off', value: '', effective: '' };
  if (/^latest$/i.test(s)) return { kind: 'latest', value: 'latest', effective: getMinVerServerLatest() };
  const stripped = s.replace(/^v/i, '');
  if (/^\\d+\\.\\d+\\.\\d+$/.test(stripped) && stripped.length <= 24) {
    return { kind: 'pinned', value: stripped, effective: stripped };
  }
  return { kind: 'invalid', value: s, effective: '' };
}

function getAvailableClientVersionOptions() {
  const srv = getMinVerServerLatest();
  const list = Array.isArray(adminClientVersionOptions) && adminClientVersionOptions.length
    ? adminClientVersionOptions.slice()
    : (srv ? [{ version: srv, deviceCount: 0, isServerLatest: true }] : []);
  if (srv && !list.some((item) => item && item.version === srv)) {
    list.unshift({ version: srv, deviceCount: 0, isServerLatest: true });
  }
  return list;
}

function countDevicesBelowVersion(targetVer) {
  if (!targetVer) return 0;
  return getAvailableClientVersionOptions().reduce((sum, item) => {
    if (!item || !item.version || !item.deviceCount) return sum;
    return compareSemver(item.version, targetVer) < 0 ? sum + Number(item.deviceCount || 0) : sum;
  }, 0);
}

function syncMinClientVerUi() {
  const input = document.getElementById('setMinClientVer');
  const clearBtn = document.getElementById('clearMinClientVerBtn');
  const hint = document.getElementById('minClientVerHint');
  if (!input) return;
  const raw = String(input.value || '').trim();
  if (clearBtn) clearBtn.style.display = raw ? '' : 'none';
  if (!hint) return;
  const parsed = normalizeMinVerDraft(raw);
  const srv = getMinVerServerLatest();
  hint.classList.remove('is-latest', 'is-error');
  if (parsed.kind === 'off') {
    hint.textContent = lang === 'zh'
      ? '当前状态：不限制版本（点击输入框或下拉箭头可选择历史/当前版本，或选 latest 自动跟随最新）'
      : 'Status: unrestricted (click to choose a version, type to filter, or pick latest to auto-follow)';
  } else if (parsed.kind === 'latest') {
    hint.classList.add('is-latest');
    const outdated = countDevicesBelowVersion(parsed.effective);
    hint.textContent = lang === 'zh'
      ? '自动跟随最新版本：当前生效门禁 v' + parsed.effective + (outdated > 0 ? '（' + outdated + ' 台已登记设备低于此版本，保存后将提示运行 agy-family update）' : '（后续服务端升级后将自动同步提高要求）')
      : 'Auto-following latest release: effective minimum is v' + parsed.effective + (outdated > 0 ? ' (' + outdated + ' registered device(s) below this version will be prompted to run agy-family update)' : ' (updates automatically when the server upgrades)');
  } else if (parsed.kind === 'pinned') {
    const outdated = countDevicesBelowVersion(parsed.effective);
    hint.textContent = lang === 'zh'
      ? '固定最低版本门禁：v' + parsed.effective + (outdated > 0 ? '（当前 ' + outdated + ' 台已登记设备低于此版本，保存后将被拒收并提示升级）' : '（低于该版本的客户端同步将被拒收并提示升级）')
      : 'Pinned minimum version: v' + parsed.effective + (outdated > 0 ? ' (' + outdated + ' registered device(s) below this version will be blocked until upgraded)' : ' (older clients will be rejected and prompted to upgrade)');
  } else {
    hint.classList.add('is-error');
    hint.textContent = lang === 'zh'
      ? '请输入完整版本号（如 ' + srv + '）、选择 latest，或留空关闭门禁'
      : 'Enter a full semver (e.g. ' + srv + '), choose latest, or leave blank to disable';
  }
}

function buildMinClientVerOptions(filterQuery) {
  const q = String(filterQuery || '').trim().toLowerCase();
  const qBare = q.replace(/^v/i, '');
  const srv = getMinVerServerLatest();
  const all = [];
  all.push({
    group: 'preset',
    value: '',
    title: lang === 'zh' ? '不限制（关闭门禁）' : 'Unrestricted (off)',
    sub: lang === 'zh' ? '允许所有版本同步' : 'Allow all client versions',
    badge: '',
    badgeCls: '',
    search: 'off unrestricted none clear 不限制 关闭 清空',
  });
  all.push({
    group: 'preset',
    value: 'latest',
    title: lang === 'zh' ? '最新版本 (latest)' : 'Latest version (latest)',
    sub: lang === 'zh' ? '服务端升级后自动跟随' : 'Auto-follows future server upgrades',
    badge: (lang === 'zh' ? '当前 v' : 'Now v') + srv,
    badgeCls: 'is-latest',
    search: ('latest newest auto follow 最新 自动跟随 v' + srv + ' ' + srv).toLowerCase(),
  });
  const versions = getAvailableClientVersionOptions();
  const seenVersions = new Set();
  for (const item of versions) {
    const ver = String(item?.version || '').replace(/^v/i, '').trim();
    if (!ver || seenVersions.has(ver)) continue;
    seenVersions.add(ver);
    const devCnt = Number(item.deviceCount || 0);
    const isLatest = Boolean(item.isServerLatest || ver === srv);
    all.push({
      group: 'version',
      value: ver,
      title: 'v' + ver,
      sub: isLatest && !devCnt ? (lang === 'zh' ? '固定当前版本' : 'Pin current release') : '',
      badge: isLatest ? (lang === 'zh' ? '当前最新' : 'Latest') : '',
      badgeCls: isLatest ? 'is-latest' : '',
      devBadge: devCnt > 0 ? (lang === 'zh' ? devCnt + ' 台设备' : devCnt + (devCnt === 1 ? ' device' : ' devices')) : '',
      mono: true,
      search: ('v' + ver + ' ' + ver + (isLatest ? ' latest 最新' : '') + (devCnt > 0 ? ' device 设备' : '')).toLowerCase(),
    });
  }
  const filtered = !q
    ? all
    : all.filter((opt) => opt.search.includes(q) || (qBare && opt.search.includes(qBare)));
  if (q && /^\\d+\\.\\d+\\.\\d+$/.test(qBare) && qBare.length <= 24 && !seenVersions.has(qBare)) {
    filtered.push({
      group: 'custom',
      value: qBare,
      title: (lang === 'zh' ? '使用自定义版本 v' : 'Use custom version v') + qBare,
      sub: '',
      badge: lang === 'zh' ? '自定义' : 'Custom',
      badgeCls: '',
      mono: true,
      search: qBare,
    });
  }
  return filtered;
}

function setMinVerFocusIndex(idx) {
  const menu = document.getElementById('minClientVerMenu');
  if (!menu) return;
  const items = Array.from(menu.querySelectorAll('.cselect-opt'));
  if (!items.length) {
    minVerFocusIdx = -1;
    return;
  }
  const clamped = ((idx % items.length) + items.length) % items.length;
  minVerFocusIdx = clamped;
  items.forEach((el, i) => el.classList.toggle('is-focused', i === clamped));
  items[clamped]?.scrollIntoView({ block: 'nearest' });
}

function closeMinClientVerMenu(returnFocus) {
  const menu = document.getElementById('minClientVerMenu');
  const combo = document.getElementById('minClientVerCombo');
  const input = document.getElementById('setMinClientVer');
  const toggleBtn = document.getElementById('toggleMinClientVerBtn');
  minVerMenuOpen = false;
  minVerMenuOptions = [];
  minVerFocusIdx = -1;
  if (menu) {
    menu.classList.remove('open');
    menu.setAttribute('aria-hidden', 'true');
    menu.innerHTML = '';
  }
  if (combo) combo.classList.remove('open');
  if (input) {
    input.setAttribute('aria-expanded', 'false');
    if (returnFocus) input.focus();
  }
  if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'false');
}

function positionMinClientVerMenu() {
  const menu = document.getElementById('minClientVerMenu');
  const combo = document.getElementById('minClientVerCombo');
  if (!menu || !combo || !minVerMenuOpen) return;
  const rect = combo.getBoundingClientRect();
  const minW = Math.max(Math.round(rect.width), 240);
  menu.style.minWidth = minW + 'px';
  menu.style.maxWidth = Math.max(minW, Math.min(460, window.innerWidth - 16)) + 'px';
  const spaceBelow = window.innerHeight - rect.bottom - 10;
  const spaceAbove = rect.top - 10;
  const maxH = Math.min(296, Math.max(140, Math.max(spaceBelow, spaceAbove) - 4));
  menu.style.maxHeight = maxH + 'px';
  const mRect = menu.getBoundingClientRect();
  let top = rect.bottom + 5;
  if (spaceBelow < mRect.height && spaceAbove > spaceBelow) {
    top = Math.max(8, rect.top - mRect.height - 5);
  }
  let left = rect.left;
  if (left + mRect.width > window.innerWidth - 8) {
    left = Math.max(8, window.innerWidth - mRect.width - 8);
  }
  menu.style.top = Math.round(top) + 'px';
  menu.style.left = Math.round(left) + 'px';
}

function selectMinClientVerOption(opt) {
  const input = document.getElementById('setMinClientVer');
  if (!input || !opt) return;
  const changed = input.value !== opt.value;
  input.value = opt.value;
  syncMinClientVerUi();
  closeMinClientVerMenu(false);
  if (changed && typeof markRulesDirty === 'function') markRulesDirty();
}

function openMinClientVerMenu(filterQuery) {
  const menu = document.getElementById('minClientVerMenu');
  const combo = document.getElementById('minClientVerCombo');
  const input = document.getElementById('setMinClientVer');
  const toggleBtn = document.getElementById('toggleMinClientVerBtn');
  if (!menu || !combo || !input) return;
  if (typeof closeRangePopover === 'function') closeRangePopover();
  closeCustomSelect(false);

  const curParsed = normalizeMinVerDraft(input.value);
  const currentVal = curParsed.kind === 'invalid' ? String(input.value || '').trim() : curParsed.value;
  const opts = buildMinClientVerOptions(filterQuery);
  minVerMenuOptions = opts;
  const checkSvg = '<svg class="cselect-check" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.2 8.4L6.4 11.6L12.8 4.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  if (!opts.length) {
    menu.innerHTML =
      '<div class="ver-opt-empty">' +
      esc(lang === 'zh'
        ? '无匹配版本 — 可直接输入如 ' + getMinVerServerLatest() + ' 或 latest'
        : 'No matching version — type e.g. ' + getMinVerServerLatest() + ' or latest') +
      '</div>';
    minVerFocusIdx = -1;
  } else {
    let html = '';
    let lastGroup = '';
    let selectedIdx = -1;
    opts.forEach((opt, idx) => {
      if (opt.group !== lastGroup) {
        lastGroup = opt.group;
        const gLabel = opt.group === 'preset'
          ? (lang === 'zh' ? '快捷策略' : 'Presets')
          : opt.group === 'custom'
            ? (lang === 'zh' ? '自定义版本' : 'Custom version')
            : (lang === 'zh' ? '可选版本（按新到旧）' : 'Available versions (newest first)');
        html += '<div class="ver-opt-group">' + esc(gLabel) + '</div>';
      }
      const isSelected = opt.value === currentVal;
      if (isSelected && selectedIdx < 0) selectedIdx = idx;
      html +=
        '<button type="button" class="cselect-opt' + (isSelected ? ' is-selected' : '') + '" role="option" aria-selected="' + (isSelected ? 'true' : 'false') + '" data-idx="' + idx + '">' +
          '<span class="ver-opt-main">' +
            '<span class="ver-opt-title' + (opt.mono ? ' mono' : '') + '">' + esc(opt.title) + '</span>' +
            (opt.badge ? '<span class="ver-opt-badge ' + esc(opt.badgeCls || '') + (opt.mono ? '' : ' mono') + '">' + esc(opt.badge) + '</span>' : '') +
            (opt.devBadge ? '<span class="ver-opt-badge is-dev">' + esc(opt.devBadge) + '</span>' : '') +
            (opt.sub ? '<span class="ver-opt-sub">' + esc(opt.sub) + '</span>' : '') +
          '</span>' +
          checkSvg +
        '</button>';
    });
    menu.innerHTML = html;
    minVerFocusIdx = selectedIdx >= 0 ? selectedIdx : 0;
  }

  minVerMenuOpen = true;
  combo.classList.add('open');
  input.setAttribute('aria-expanded', 'true');
  if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'true');
  menu.setAttribute('aria-hidden', 'false');
  menu.style.visibility = 'hidden';
  menu.classList.add('open');
  positionMinClientVerMenu();
  menu.style.visibility = '';
  if (minVerFocusIdx >= 0) setMinVerFocusIndex(minVerFocusIdx);
}

(function bindMinClientVerCombo() {
  const combo = document.getElementById('minClientVerCombo');
  const input = document.getElementById('setMinClientVer');
  const clearBtn = document.getElementById('clearMinClientVerBtn');
  const toggleBtn = document.getElementById('toggleMinClientVerBtn');
  const menu = document.getElementById('minClientVerMenu');
  if (!combo || !input || !menu) return;

  combo.addEventListener('click', (e) => e.stopPropagation());
  menu.addEventListener('mousedown', (e) => {
    // Prevent input blur before click registers
    e.preventDefault();
  });
  menu.addEventListener('click', (e) => {
    e.stopPropagation();
    const optBtn = e.target.closest('.cselect-opt');
    if (!optBtn) return;
    const idx = Number(optBtn.getAttribute('data-idx'));
    const picked = minVerMenuOptions[idx];
    if (picked) selectMinClientVerOption(picked);
  });

  input.addEventListener('focus', () => {
    if (!minVerMenuOpen) openMinClientVerMenu('');
  });
  input.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!minVerMenuOpen) openMinClientVerMenu('');
  });
  input.addEventListener('input', () => {
    syncMinClientVerUi();
    openMinClientVerMenu(input.value);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!minVerMenuOpen) openMinClientVerMenu('');
      else setMinVerFocusIndex(minVerFocusIdx + 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!minVerMenuOpen) openMinClientVerMenu('');
      else setMinVerFocusIndex(minVerFocusIdx - 1);
    } else if (e.key === 'Enter' && minVerMenuOpen) {
      if (minVerFocusIdx >= 0 && minVerMenuOptions[minVerFocusIdx]) {
        e.preventDefault();
        selectMinClientVerOption(minVerMenuOptions[minVerFocusIdx]);
      }
    } else if (e.key === 'Escape' && minVerMenuOpen) {
      e.preventDefault();
      e.stopPropagation();
      closeMinClientVerMenu(false);
    } else if (e.key === 'Tab' && minVerMenuOpen) {
      closeMinClientVerMenu(false);
    }
  });

  clearBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    input.value = '';
    syncMinClientVerUi();
    openMinClientVerMenu('');
    input.focus();
  });
  toggleBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (minVerMenuOpen) {
      closeMinClientVerMenu(false);
    } else {
      openMinClientVerMenu('');
      input.focus();
    }
  });
})();

// --- Rules Panel: Policy Cards, Segmented Access Control & Privacy Switches ---
function markRulesDirty() {
  const msg = document.getElementById('settingsMsg');
  if (!msg) return;
  msg.style.color = 'var(--muted)';
  msg.textContent = lang === 'zh' ? '有未保存更改' : 'Unsaved changes';
}

function syncRulesControlsUi() {
  const policyVal = document.getElementById('setOverQuotaAction')?.value || 'notify';
  const fullSyncRow = document.getElementById('autoLockFullSyncRow');
  if (fullSyncRow) fullSyncRow.hidden = policyVal !== 'auto-lock';
  document.querySelectorAll('#overQuotaActionGrid .policy-card').forEach((btn) => {
    const active = btn.getAttribute('data-policy') === policyVal;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-checked', active ? 'true' : 'false');
  });

  const accessVal = document.getElementById('setAccessMode')?.value === 'public' ? 'public' : 'cli-only';
  document.querySelectorAll('#accessModeSeg .seg-pick-btn').forEach((btn) => {
    const active = btn.getAttribute('data-access') === accessVal;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-checked', active ? 'true' : 'false');
  });
  const accessHint = document.getElementById('accessModeHint');
  if (accessHint) {
    accessHint.innerHTML = accessVal === 'cli-only'
      ? (lang === 'zh'
          ? '推荐 · 零密码，成员通过 <code class="inline-preview mono">agy-family open</code> 免密进入'
          : 'Recommended · passwordless access via <code class="inline-preview mono">agy-family open</code>')
      : (lang === 'zh'
          ? '知道网址即可只读查看，可在下方高级设置附加查看密码'
          : 'Anyone with the URL can view read-only (optional view key in Advanced)');
  }

  const maskEmail = Boolean(document.getElementById('setMaskEmail')?.checked);
  const emailDesc = document.getElementById('maskEmailDesc');
  if (emailDesc) {
    emailDesc.innerHTML = maskEmail
      ? (lang === 'zh'
          ? '已开启 · 看板显示为 <code class="inline-preview mono">xy***@gmail.com</code>'
          : 'On · shown on board as <code class="inline-preview mono">xy***@gmail.com</code>')
      : (lang === 'zh'
          ? '已关闭 · 看板访问者可见完整邮箱'
          : 'Off · full email addresses visible on board');
  }

  const maskIp = Boolean(document.getElementById('setMaskIp')?.checked);
  const ipDesc = document.getElementById('maskIpDesc');
  if (ipDesc) {
    ipDesc.innerHTML = maskIp
      ? (lang === 'zh'
          ? '已开启 · 看板显示为 <code class="inline-preview mono">104.233.*.*</code>'
          : 'On · shown on board as <code class="inline-preview mono">104.233.*.*</code>')
      : (lang === 'zh'
          ? '已关闭 · 看板访问者可见完整 IP 地址'
          : 'Off · full IP addresses visible on board');
  }
}

(function bindRulesPanelControls() {
  const policyGrid = document.getElementById('overQuotaActionGrid');
  const policyInput = document.getElementById('setOverQuotaAction');
  if (policyGrid && policyInput) {
    const cards = () => Array.from(policyGrid.querySelectorAll('.policy-card'));
    policyGrid.addEventListener('click', (e) => {
      const btn = e.target.closest('.policy-card');
      if (!btn) return;
      const next = btn.getAttribute('data-policy') || 'notify';
      if (policyInput.value !== next) {
        policyInput.value = next;
        syncRulesControlsUi();
        markRulesDirty();
      }
    });
    policyGrid.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const list = cards();
      const idx = list.indexOf(document.activeElement);
      if (idx < 0) return;
      e.preventDefault();
      const nextIdx = (idx + (e.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length;
      const target = list[nextIdx];
      target.focus();
      policyInput.value = target.getAttribute('data-policy') || 'notify';
      syncRulesControlsUi();
      markRulesDirty();
    });
  }

  const accessSeg = document.getElementById('accessModeSeg');
  const accessInput = document.getElementById('setAccessMode');
  if (accessSeg && accessInput) {
    accessSeg.addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-pick-btn');
      if (!btn) return;
      const next = btn.getAttribute('data-access') === 'public' ? 'public' : 'cli-only';
      if (accessInput.value !== next) {
        accessInput.value = next;
        syncRulesControlsUi();
        markRulesDirty();
      }
    });
  }

  document.getElementById('setMaskEmail')?.addEventListener('change', () => {
    syncRulesControlsUi();
    markRulesDirty();
  });
  document.getElementById('setMaskIp')?.addEventListener('change', () => {
    syncRulesControlsUi();
    markRulesDirty();
  });
  ['setUnlimitedGemini', 'setUnlimitedClaude'].forEach((id) => {
    document.getElementById(id)?.addEventListener('change', markRulesDirty);
  });

  ['setBoardTitle', 'setSyncInterval', 'setAutoLockRequireFullSync', 'setWarnPct', 'setOfflineHrs', 'setTimezone', 'setViewKey', 'setMinClientVer'].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('input', markRulesDirty);
    el.addEventListener('change', markRulesDirty);
  });
  document.getElementById('minClientVerMenu')?.addEventListener('click', (e) => {
    if (e.target.closest('.cselect-opt')) markRulesDirty();
  });
  document.getElementById('clearMinClientVerBtn')?.addEventListener('click', markRulesDirty);
})();

const ALLOWED_REFRESH_SECS = [0, 5, 10, 15, 30, 60, 120, 300];
let autoRefreshSec = (() => {
  const raw = localStorage.getItem('agf_refresh_sec');
  if (raw === null || raw === '') return 120;
  const n = Number(raw);
  return ALLOWED_REFRESH_SECS.includes(n) ? n : 120;
})();
let autoRefreshTimer = null;
let lastBoardFetchedAt = 0;
let lastUserInteractionAt = Date.now();

function noteUserInteraction() {
  const prevIdle = Date.now() - lastUserInteractionAt > 300_000;
  lastUserInteractionAt = Date.now();
  if (prevIdle) maybeWakeAutoRefresh();
}
window.addEventListener('pointerdown', noteUserInteraction, { passive: true });
window.addEventListener('keydown', noteUserInteraction, { passive: true });

function formatRefreshLabel(sec) {
  if (!sec) return lang === 'zh' ? '关闭' : 'Off';
  if (sec < 60) return sec + 's';
  return Math.round(sec / 60) + 'm';
}

function computeEffectiveRefreshDelayMs() {
  let delayMs = autoRefreshSec * 1000;
  if (Date.now() - lastUserInteractionAt > 300_000 && delayMs > 0 && delayMs < 300_000) {
    delayMs = 300_000;
  }
  if (typeof consecutiveBoardErrors === 'number' && consecutiveBoardErrors > 0) {
    delayMs = Math.min(300_000, delayMs * Math.pow(2, Math.min(consecutiveBoardErrors, 4)));
  }
  return delayMs;
}

function scheduleAutoRefresh(delayOverrideMs) {
  if (autoRefreshTimer) {
    clearTimeout(autoRefreshTimer);
    autoRefreshTimer = null;
  }
  const sel = document.getElementById('autoRefreshSelect');
  if (sel && String(sel.value) !== String(autoRefreshSec)) sel.value = String(autoRefreshSec);
  if (sel) updateCustomSelectTrigger(sel);
  const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
  const dot = document.getElementById('syncDot');
  if (dot) dot.classList.toggle('paused', autoRefreshSec <= 0 || isOffline);
  if (autoRefreshSec > 0 && !boardInFlight && !boardAuthGated && !document.hidden && !isOffline) {
    const delay = typeof delayOverrideMs === 'number' && delayOverrideMs >= 0
      ? delayOverrideMs
      : computeEffectiveRefreshDelayMs();
    autoRefreshTimer = setTimeout(() => {
      autoRefreshTimer = null;
      if (document.hidden || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
        return;
      }
      fetchBoard({ silent: true }).catch(() => {});
    }, delay);
  }
}

function maybeWakeAutoRefresh() {
  if (document.hidden || (typeof navigator !== 'undefined' && navigator.onLine === false) || autoRefreshSec <= 0 || boardInFlight || boardAuthGated) return;
  const elapsed = Date.now() - lastBoardFetchedAt;
  const intervalMs = computeEffectiveRefreshDelayMs();
  if (elapsed >= intervalMs) {
    fetchBoard({ silent: true }).catch(() => {});
  } else if (!autoRefreshTimer) {
    scheduleAutoRefresh(Math.max(300, intervalMs - elapsed));
  }
}

document.getElementById('autoRefreshSelect')?.addEventListener('change', (ev) => {
  const n = Number(ev.target.value);
  autoRefreshSec = ALLOWED_REFRESH_SECS.includes(n) ? n : 120;
  localStorage.setItem('agf_refresh_sec', String(autoRefreshSec));
  showToast(
    autoRefreshSec > 0
      ? (lang === 'zh' ? '已设为每 ' + formatRefreshLabel(autoRefreshSec) + ' 自动刷新' : 'Auto-refresh set to every ' + formatRefreshLabel(autoRefreshSec))
      : (lang === 'zh' ? '已关闭自动刷新' : 'Auto-refresh turned off'),
  );
  if (autoRefreshSec > 0 && !boardInFlight && !boardAuthGated) {
    const elapsed = Date.now() - lastBoardFetchedAt;
    const intervalMs = autoRefreshSec * 1000;
    if (elapsed >= intervalMs) {
      scheduleAutoRefresh();
      fetchBoard({ silent: true }).catch(() => {});
    } else {
      scheduleAutoRefresh(Math.max(300, intervalMs - elapsed));
    }
  } else {
    scheduleAutoRefresh();
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (autoRefreshTimer) {
      clearTimeout(autoRefreshTimer);
      autoRefreshTimer = null;
    }
  } else {
    maybeWakeAutoRefresh();
  }
});
window.addEventListener('focus', maybeWakeAutoRefresh);
window.addEventListener('online', () => {
  consecutiveBoardErrors = 0;
  maybeWakeAutoRefresh();
});
window.addEventListener('offline', () => {
  scheduleAutoRefresh();
});

document.getElementById('refreshBtn')?.addEventListener('click', () => {
  fetchBoard();
});

function fmtShortDate(isoKey) {
  const parts = String(isoKey || '').split('-');
  if (parts.length !== 3) return String(isoKey || '');
  return parts[1] + '/' + parts[2];
}

function getTodayBoardKey() {
  const d = new Date(Date.now() + (Number(boardTzOffsetMin) || 0) * 60000);
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
}

function isoDateDiffDays(aKey, bKey) {
  const pa = String(aKey || '').split('-').map(Number);
  const pb = String(bKey || '').split('-').map(Number);
  if (pa.length !== 3 || pb.length !== 3) return 1;
  const ta = Date.UTC(pa[0], pa[1] - 1, pa[2]);
  const tb = Date.UTC(pb[0], pb[1] - 1, pb[2]);
  return Math.round(Math.abs(tb - ta) / 86400000) + 1;
}

function updateRangeTriggerLabel(winObj) {
  const lblEl = document.getElementById('rangeLabel');
  const datesEl = document.getElementById('rangeDates');
  if (!lblEl || !datesEl) return;

  const wFrom = winObj?.fromDate || (period === 'custom' ? customFrom : '');
  const wTo = winObj?.toDate || (period === 'custom' ? (customTo || customFrom) : '');
  const presetLabels = {
    today: t('today'),
    yesterday: lang === 'zh' ? '昨日' : 'Yesterday',
    '7d': t('week'),
    cycle: t('cycle'),
    '30d': t('days30'),
  };

  const starts = period === 'cycle' ? winObj?.poolStarts : null;
  const split = Boolean(starts?.gemini && starts?.thirdParty && starts.gemini !== starts.thirdParty);
  datesEl.classList.toggle('split-cycle', split);
  datesEl.title = '';
  if (starts) {
    lblEl.textContent = t('cycle');
    const toNow = lang === 'zh' ? '–至今' : '–now';
    datesEl.textContent = split
      ? 'Gemini ' + fmtBoardTime(starts.gemini) + toNow + '\\nClaude ' + fmtBoardTime(starts.thirdParty) + toNow
      : fmtBoardTime(winObj.startMs) + toNow;
    datesEl.title = lang === 'zh' ? '按看板时区和各池起点统计。缺少小时内读数时为估算。'
      : 'Each pool uses its own start in board time. Partial hours without earlier readings are estimates.';
  } else if (period === 'custom' && wFrom) {
    const s = fmtShortDate(wFrom);
    const e = fmtShortDate(wTo || wFrom);
    const days = winObj?.days || isoDateDiffDays(wFrom, wTo || wFrom);
    lblEl.textContent = s === e ? s : s + ' – ' + e;
    datesEl.textContent = days === 1
      ? (lang === 'zh' ? '单日' : '1d')
      : (lang === 'zh' ? days + ' 天' : days + 'd');
  } else {
    lblEl.textContent = presetLabels[period] || t('today');
    if (wFrom) {
      const s = fmtShortDate(wFrom);
      const e = fmtShortDate(wTo || wFrom);
      datesEl.textContent = s === e ? s : s + '–' + e;
    } else {
      datesEl.textContent = '';
    }
  }

  document.querySelectorAll('#periodPresets button').forEach((b) => {
    b.classList.toggle('active', b.getAttribute('data-p') === period);
  });
}

function renderRangeCalendar() {
  const titleEl = document.getElementById('calMonthTitle');
  const wkEl = document.getElementById('calWeekdays');
  const daysEl = document.getElementById('calDays');
  const sumEl = document.getElementById('calSummary');
  const applyBtn = document.getElementById('calApplyBtn');
  const nextBtn = document.getElementById('calNextBtn');
  if (!titleEl || !wkEl || !daysEl) return;

  const todayKey = getTodayBoardKey();
  const todayParts = todayKey.split('-').map(Number);
  const enMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  titleEl.textContent = lang === 'zh'
    ? calYear + '年 ' + String(calMonth + 1).padStart(2, '0') + '月'
    : enMonths[calMonth] + ' ' + calYear;

  if (nextBtn) {
    nextBtn.disabled = calYear > todayParts[0] || (calYear === todayParts[0] && calMonth >= todayParts[1] - 1);
  }

  const wds = lang === 'zh' ? ['一', '二', '三', '四', '五', '六', '日'] : ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
  wkEl.innerHTML = wds.map((w) => '<span>' + w + '</span>').join('');

  const firstDow = (new Date(Date.UTC(calYear, calMonth, 1)).getUTCDay() + 6) % 7;
  const daysInMonth = new Date(Date.UTC(calYear, calMonth + 1, 0)).getUTCDate();
  const prevMonthDays = new Date(Date.UTC(calYear, calMonth, 0)).getUTCDate();

  let rangeA = draftFrom;
  let rangeB = draftTo || (draftFrom && hoverDay ? hoverDay : '');
  if (rangeA && rangeB && rangeA > rangeB) {
    const tmp = rangeA;
    rangeA = rangeB;
    rangeB = tmp;
  }

  const cells = [];
  for (let i = 0; i < 42; i++) {
    let y = calYear;
    let m = calMonth;
    let d = 1;
    let isOther = false;
    if (i < firstDow) {
      isOther = true;
      m -= 1;
      if (m < 0) { m = 11; y -= 1; }
      d = prevMonthDays - firstDow + i + 1;
    } else if (i >= firstDow + daysInMonth) {
      isOther = true;
      m += 1;
      if (m > 11) { m = 0; y += 1; }
      d = i - firstDow - daysInMonth + 1;
    } else {
      d = i - firstDow + 1;
    }
    const key = y + '-' + String(m + 1).padStart(2, '0') + '-' + String(d).padStart(2, '0');
    const isFuture = key > todayKey;
    const isEdge = Boolean((rangeA && key === rangeA) || (rangeB && key === rangeB));
    const inRange = Boolean(rangeA && rangeB && key > rangeA && key < rangeB);
    const cls = ['cal-day'];
    if (isOther) cls.push('other-month');
    if (key === todayKey) cls.push('is-today');
    if (isEdge) cls.push('edge');
    else if (inRange) cls.push('in-range');
    cells.push(
      '<button type="button" class="' + cls.join(' ') + '" data-day="' + key + '"' + (isFuture ? ' disabled' : '') + '>' + d + '</button>',
    );
  }
  daysEl.innerHTML = cells.join('');

  if (sumEl) {
    if (draftFrom && draftTo) {
      const a = draftFrom <= draftTo ? draftFrom : draftTo;
      const b = draftFrom <= draftTo ? draftTo : draftFrom;
      const cnt = isoDateDiffDays(a, b);
      sumEl.textContent = a === b
        ? fmtShortDate(a) + (lang === 'zh' ? ' (单日)' : ' (1d)')
        : fmtShortDate(a) + ' → ' + fmtShortDate(b) + ' · ' + cnt + (lang === 'zh' ? ' 天' : 'd');
    } else if (draftFrom) {
      sumEl.textContent = lang === 'zh'
        ? '起点 ' + fmtShortDate(draftFrom) + '，再点选结束日'
        : 'Start ' + fmtShortDate(draftFrom) + ', pick end date';
    } else {
      sumEl.textContent = lang === 'zh' ? '点击日期选择起止范围' : 'Click start & end dates';
    }
  }
  if (applyBtn) {
    applyBtn.disabled = !draftFrom;
  }
}

function openRangePopover() {
  closeCustomSelect(false);
  closeMinClientVerMenu(false);
  const picker = document.getElementById('rangePicker');
  const trigger = document.getElementById('rangeTrigger');
  if (!picker || !trigger) return;
  const win = lastBoardData?.window;
  const todayKey = getTodayBoardKey();
  draftFrom = period === 'custom' && customFrom ? customFrom : (win?.fromDate || todayKey);
  draftTo = period === 'custom' && (customTo || customFrom) ? (customTo || customFrom) : (win?.toDate || todayKey);
  hoverDay = '';
  const anchorParts = (draftTo || todayKey).split('-').map(Number);
  if (anchorParts.length === 3) {
    calYear = anchorParts[0];
    calMonth = anchorParts[1] - 1;
  }
  renderRangeCalendar();
  picker.classList.add('open');
  trigger.setAttribute('aria-expanded', 'true');
}

function closeRangePopover() {
  const picker = document.getElementById('rangePicker');
  const trigger = document.getElementById('rangeTrigger');
  if (picker) picker.classList.remove('open');
  if (trigger) trigger.setAttribute('aria-expanded', 'false');
}

document.getElementById('rangeTrigger')?.addEventListener('click', (e) => {
  e.stopPropagation();
  const picker = document.getElementById('rangePicker');
  if (picker?.classList.contains('open')) closeRangePopover();
  else openRangePopover();
});

document.getElementById('rangePopover')?.addEventListener('click', (e) => {
  e.stopPropagation();
});

document.addEventListener('click', () => {
  closeRangePopover();
  closeCustomSelect(false);
  closeMinClientVerMenu(false);
});
document.addEventListener('keydown', (e) => {
  if (confirmResolver) {
    if (e.key === 'Escape') {
      e.preventDefault();
      resolveConfirmDialog(false);
    }
    return;
  }
  if (activeCustomSelect) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeCustomSelect(true);
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setMenuFocusIndex(activeCustomFocusIdx + 1);
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setMenuFocusIndex(activeCustomFocusIdx - 1);
      return;
    }
    if (e.key === 'Home') {
      e.preventDefault();
      setMenuFocusIndex(0);
      return;
    }
    if (e.key === 'End') {
      e.preventDefault();
      setMenuFocusIndex(activeCustomSelect.options.length - 1);
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const opt = activeCustomSelect.options[activeCustomFocusIdx];
      if (opt) {
        const changed = activeCustomSelect.value !== opt.value;
        activeCustomSelect.value = opt.value;
        updateCustomSelectTrigger(activeCustomSelect);
        if (changed) activeCustomSelect.dispatchEvent(new Event('change', { bubbles: true }));
      }
      closeCustomSelect(true);
      return;
    }
  }
  if (e.key === 'Escape') {
    if (document.getElementById('confirmOverlay')?.classList.contains('open')) {
      resolveConfirmDialog(false);
      return;
    }
    if (document.getElementById('rangePopover')?.classList.contains('open')) {
      closeRangePopover();
      return;
    }
    if (minVerMenuOpen) {
      closeMinClientVerMenu(false);
      return;
    }
    if (document.getElementById('upgradeOverlay')?.classList.contains('open')) {
      closeUpgradeModal();
      return;
    }
    if (document.getElementById('guideOverlay')?.classList.contains('open')) {
      document.getElementById('guideOverlay').classList.remove('open');
      syncModalScrollLock();
      return;
    }
    if (document.getElementById('adminOverlay')?.classList.contains('open')) {
      pendingAdminTab = '';
      pendingAdminFocus = '';
      if (typeof resetBatchQuotaEditor === 'function') resetBatchQuotaEditor();
      closeMinClientVerMenu(false);
      document.getElementById('adminOverlay').classList.remove('open');
      syncModalScrollLock();
      return;
    }
  }
});

document.querySelectorAll('#periodPresets button').forEach((btn) => {
  btn.addEventListener('click', () => {
    const nextPeriod = btn.getAttribute('data-p') || 'today';
    period = nextPeriod;
    customFrom = '';
    customTo = '';
    if (!chartModeManual) {
      chartMode = (period === 'today' || period === 'yesterday') ? 'hourly' : 'daily';
    }
    updateRangeTriggerLabel(null);
    closeRangePopover();
    fetchBoard({ triggerBtn: document.getElementById('rangeTrigger') });
  });
});

document.getElementById('calPrevBtn')?.addEventListener('click', () => {
  calMonth -= 1;
  if (calMonth < 0) { calMonth = 11; calYear -= 1; }
  renderRangeCalendar();
});
document.getElementById('calNextBtn')?.addEventListener('click', () => {
  calMonth += 1;
  if (calMonth > 11) { calMonth = 0; calYear += 1; }
  renderRangeCalendar();
});

document.getElementById('calDays')?.addEventListener('click', (e) => {
  const btn = e.target.closest('button.cal-day');
  if (!btn || btn.disabled) return;
  const day = btn.getAttribute('data-day');
  if (!day) return;
  if (!draftFrom || (draftFrom && draftTo)) {
    draftFrom = day;
    draftTo = '';
    hoverDay = '';
  } else {
    if (day < draftFrom) {
      draftTo = draftFrom;
      draftFrom = day;
    } else {
      draftTo = day;
    }
    hoverDay = '';
  }
  renderRangeCalendar();
});

document.getElementById('calDays')?.addEventListener('mouseover', (e) => {
  if (!draftFrom || draftTo) return;
  const btn = e.target.closest('button.cal-day');
  if (!btn || btn.disabled) return;
  const day = btn.getAttribute('data-day') || '';
  if (day !== hoverDay) {
    hoverDay = day;
    renderRangeCalendar();
  }
});

document.getElementById('calApplyBtn')?.addEventListener('click', () => {
  if (!draftFrom) return;
  const a = draftTo && draftTo < draftFrom ? draftTo : draftFrom;
  const b = draftTo ? (draftTo < draftFrom ? draftFrom : draftTo) : draftFrom;
  period = 'custom';
  customFrom = a;
  customTo = b;
  const days = isoDateDiffDays(a, b);
  if (!chartModeManual) {
    chartMode = days === 1 ? 'hourly' : 'daily';
  }
  updateRangeTriggerLabel({ fromDate: a, toDate: b, days });
  closeRangePopover();
  fetchBoard({ triggerBtn: document.getElementById('rangeTrigger') });
});

document.querySelectorAll('#sourceFilter button').forEach((btn) => {
  btn.addEventListener('click', () => {
    const nextSrc = btn.getAttribute('data-src') || 'all';
    document.querySelectorAll('#sourceFilter button').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    sourceFilter = nextSrc;
    fetchBoard({ triggerBtn: btn });
  });
});

document.querySelectorAll('#chartModeTabs button').forEach((btn) => {
  btn.addEventListener('click', () => {
    chartMode = btn.getAttribute('data-mode') || 'hourly';
    chartModeManual = true;
    if (lastBoardData) renderActivityChart(lastBoardData);
  });
});

document.getElementById('memberTableHead')?.addEventListener('click', (e) => {
  const th = e.target.closest('th.sortable');
  if (!th) return;
  const key = th.getAttribute('data-sort');
  if (!key) return;
  if (sortKey === key) {
    sortDir = sortDir === 'desc' ? 'asc' : 'desc';
  } else {
    sortKey = key;
    sortDir = 'desc';
  }
  if (lastBoardData) {
    renderMemberRows(lastBoardData);
    triggerReveal(document.getElementById('memberRows'));
    if (expandedMemberId) loadMemberDetail(expandedMemberId);
  }
});

function downloadCsv(blob, filename) {
  const objUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(objUrl);
}

document.getElementById('exportCsvBtn').addEventListener('click', async () => {
  const btn = document.getElementById('exportCsvBtn');
  await withBtnLoading(btn, async () => {
    const qs = buildBoardQueryParams(true);
    try {
      const res = await fetch('/api/board/export.csv?' + qs.toString(), { headers: viewHeaders(), credentials: 'same-origin', redirect: 'error' });
      if (!res.ok) return;
      const blob = await res.blob();
      const tag = period === 'custom' && customFrom ? (customFrom + '_' + (customTo || customFrom)) : period;
      downloadCsv(blob, 'agy-family-' + tag + (sourceFilter !== 'all' ? '-' + sourceFilter : '') + '.csv');
      showToast(lang === 'zh' ? 'CSV 报表已导出' : 'CSV exported');
    } catch {}
  });
});

function openGuideModal() {
  renderGuideBody();
  document.getElementById('guideOverlay').classList.add('open');
  syncModalScrollLock();
}
function openUpgradeModal() {
  renderUpgradeModal();
  document.getElementById('upgradeOverlay').classList.add('open');
  syncModalScrollLock();
  if (!releaseCheckInfo || (hasAdminAuth() && releaseCheckInfo.deployHookConfigured === undefined)) {
    fetchLatestReleaseInfo();
  }
}
function closeUpgradeModal() {
  document.getElementById('upgradeOverlay').classList.remove('open');
  syncModalScrollLock();
}
document.getElementById('guideBtn').addEventListener('click', openGuideModal);
document.getElementById('boardVersionBadge')?.addEventListener('click', openUpgradeModal);
document.getElementById('adminSidebarVersion')?.addEventListener('click', openUpgradeModal);
document.getElementById('closeUpgrade')?.addEventListener('click', closeUpgradeModal);
document.getElementById('upgradeOverlay')?.addEventListener('click', (e) => {
  if (e.target === e.currentTarget) closeUpgradeModal();
});
document.getElementById('upgradeBody')?.addEventListener('click', async (e) => {
  const recheckBtn = e.target.closest('#recheckReleaseBtn');
  if (recheckBtn) {
    await withBtnLoading(recheckBtn, async () => {
      const res = await fetchLatestReleaseInfo({ force: hasAdminAuth() });
      if (!res || !res.ok) {
        showToast(lang === 'zh' ? '暂时无法连接 npm / GitHub 检查版本' : 'Could not reach npm / GitHub', 'err');
      } else if (res.hasUpdate) {
        showToast(lang === 'zh' ? '发现新版本 v' + res.latestVersion : 'Update available: v' + res.latestVersion);
      } else {
        showToast(lang === 'zh' ? '当前已是最新版本 v' + res.currentVersion : 'Already up to date: v' + res.currentVersion);
      }
    });
    return;
  }
  const triggerBtn = e.target.closest('#triggerServerUpgradeBtn');
  if (triggerBtn) {
    const curVer = String(boardServerVersion || adminServerVersion || releaseCheckInfo?.currentVersion || DEFAULT_SERVER_VERSION).replace(/^v/i, '').trim();
    const ok = await showConfirmDialog({
      title: lang === 'zh' ? '触发云端更新部署' : 'Trigger Cloud Upgrade',
      message: lang === 'zh'
        ? '确定通过已配置的 Deploy Hook 触发云端重新构建部署吗？部署期间原有数据、成员和密钥都会完整保留。'
        : 'Trigger a cloud redeploy via your configured Deploy Hook? All data, members, and keys stay intact.',
      confirmText: lang === 'zh' ? '确认触发部署' : 'Deploy now',
    });
    if (!ok) return;
    await withBtnLoading(triggerBtn, async () => {
      try {
        const res = await adminReq('/api/admin/upgrade', { method: 'POST', body: '{}' });
        upgradePollState = {
          phase: 'running',
          msg: lang === 'zh'
            ? '已触发云端构建部署（' + (res.targetHost || 'Webhook') + '），正在监听新版本上线…'
            : 'Deploy triggered (' + (res.targetHost || 'Webhook') + '), waiting for the new version to come online…',
        };
        renderUpgradeModal();
        startUpgradeHealthPoll(curVer);
      } catch (err) {
        upgradePollState = { phase: 'err', msg: err.message || (lang === 'zh' ? '触发失败' : 'Trigger failed') };
        renderUpgradeModal();
      }
    });
    return;
  }
  if (e.target.closest('#reloadAfterUpgradeBtn')) {
    location.reload();
    return;
  }
  if (e.target.closest('#jumpDeployHookBtn')) {
    closeUpgradeModal();
    const adminOverlayEl = document.getElementById('adminOverlay');
    const adminContentEl = document.getElementById('adminContent');
    const adminAlreadyReady =
      hasAdminAuth() &&
      Boolean(adminOverlayEl?.classList.contains('open')) &&
      adminContentEl?.style.display !== 'none';
    if (adminAlreadyReady) {
      activateAdminTab('rules');
      focusAdminTargetField('deployHook');
    } else {
      pendingAdminTab = 'rules';
      pendingAdminFocus = 'deployHook';
      document.getElementById('adminBtn')?.click();
    }
  }
});
document.getElementById('clearDeployHookTokenBtn')?.addEventListener('click', () => {
  pendingClearDeployHookToken = true;
  const inp = document.getElementById('setDeployHookToken');
  if (inp) {
    inp.value = '';
    inp.placeholder = lang === 'zh' ? '将在点击“保存配置”后清除已存 Token' : 'Will clear saved token on Save';
  }
  const btn = document.getElementById('clearDeployHookTokenBtn');
  if (btn) btn.style.display = 'none';
});
document.getElementById('closeGuide').addEventListener('click', () => {
  document.getElementById('guideOverlay').classList.remove('open');
  syncModalScrollLock();
});
document.getElementById('guideOverlay').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) {
    document.getElementById('guideOverlay').classList.remove('open');
    syncModalScrollLock();
  }
});

document.getElementById('cleanModeBtn')?.addEventListener('click', () => {
  cleanMode = !cleanMode;
  localStorage.setItem('agf_clean_mode', cleanMode ? '1' : '0');
  applyCleanMode();
});
document.getElementById('langBtn').addEventListener('click', () => {
  lang = lang === 'zh' ? 'en' : 'zh';
  localStorage.setItem('agf_lang', lang);
  applyI18n();
  fetchBoard();
  if (typeof renderWeeklySnapshotsPanel === 'function' && hasAdminAuth()) {
    renderWeeklySnapshotsPanel();
  }
  if (typeof renderAdminQuotaSummaryBar === 'function' && hasAdminAuth()) {
    renderAdminQuotaSummaryBar();
  }
});
document.getElementById('themeBtn').addEventListener('click', () => {
  theme = theme === 'dark' ? 'light' : 'dark';
  localStorage.setItem('agf_theme', theme);
  applyTheme();
});
document.getElementById('adminBtn').addEventListener('click', () => {
  document.getElementById('adminOverlay').classList.add('open');
  syncModalScrollLock();
  if (hasAdminAuth()) {
    updateAdminHeaderTitle();
    loadAdmin().catch(() => {
      adminKey = '';
      isAdminSession = false;
      setAdminUnlockedState(false);
      updateAdminHeaderTitle();
    });
  } else {
    setAdminUnlockedState(false);
    updateAdminHeaderTitle();
    setTimeout(() => document.getElementById('adminKeyInput')?.focus(), 30);
  }
});
document.getElementById('closeAdmin').addEventListener('click', () => {
  pendingAdminTab = '';
  pendingAdminFocus = '';
  if (typeof resetBatchQuotaEditor === 'function') resetBatchQuotaEditor();
  closeMinClientVerMenu(false);
  document.getElementById('adminOverlay').classList.remove('open');
  syncModalScrollLock();
});
document.getElementById('adminOverlay').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) {
    pendingAdminTab = '';
    pendingAdminFocus = '';
    if (typeof resetBatchQuotaEditor === 'function') resetBatchQuotaEditor();
    closeMinClientVerMenu(false);
    document.getElementById('adminOverlay').classList.remove('open');
    syncModalScrollLock();
  }
});
document.getElementById('adminLockBtn').addEventListener('click', async () => {
  pendingAdminTab = '';
  pendingAdminFocus = '';
  if (typeof resetBatchQuotaEditor === 'function') resetBatchQuotaEditor();
  adminKey = '';
  const wasCookieAdmin = isAdminSession;
  isAdminSession = false;
  sessionStorage.removeItem('agf_admin_key');
  if (wasCookieAdmin) {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin', headers: { 'X-Requested-With': 'agy-family' } }).catch(() => {});
  }
  if (lastBoardData?.viewer?.authMode === 'cli-only') {
    location.reload();
    return;
  }
  setAdminUnlockedState(false);
  document.getElementById('adminKeyInput').value = '';
  updateAdminHeaderTitle();
  setTimeout(() => document.getElementById('adminKeyInput')?.focus(), 30);
});
document.getElementById('adminLoginBtn').addEventListener('click', async () => {
  const btn = document.getElementById('adminLoginBtn');
  const enteredKey = document.getElementById('adminKeyInput').value.trim();
  document.getElementById('adminAuthErr').textContent = '';
  if (!enteredKey) return;
  await withBtnLoading(btn, async () => {
    try {
      const r = await fetch('/api/auth/admin-session', {
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': enteredKey, 'X-Requested-With': 'agy-family' },
        body: '{}',
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
      isAdminSession = true;
      adminKey = '';
      document.getElementById('adminKeyInput').value = '';
      await loadAdmin();
    } catch (e) {
      adminKey = '';
      document.getElementById('adminAuthErr').textContent = e.message;
    }
  });
});
document.getElementById('adminKeyInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') document.getElementById('adminLoginBtn').click();
});

document.getElementById('createMemberBtn').addEventListener('click', async () => {
  const btn = document.getElementById('createMemberBtn');
  const name = document.getElementById('newMemberName').value.trim();
  const errEl = document.getElementById('createMemberErr');
  if (errEl) errEl.textContent = '';
  if (!name) return;
  const rawQuota = document.getElementById('newQuotaPct').value.trim();
  if (typeof evaluateQuotaDraft === 'function') {
    const draft = evaluateQuotaDraft(rawQuota, null);
    if (!draft.valid) {
      if (typeof syncNewMemberQuotaHint === 'function') syncNewMemberQuotaHint();
      if (errEl) errEl.textContent = draft.text;
      return;
    }
  }
  const quotaPct = rawQuota === '' ? null : Number(rawQuota);
  const rawEmail = (document.getElementById('newMemberEmail')?.value || '').trim();
  const usageSinceNow = Boolean(document.getElementById('newMemberUsageSinceNow')?.checked);
  await withBtnLoading(btn, async () => {
    try {
      const res = await adminReq('/api/admin/members', {
        method: 'POST',
        body: JSON.stringify({
          name,
          role: document.getElementById('newMemberRole').value,
          color: document.getElementById('newMemberColor').value,
          quotaPct,
          ...(rawEmail ? { email: rawEmail } : {}),
          ...(usageSinceNow ? { usageSince: 'now' } : {}),
        }),
      });
      document.getElementById('newMemberName').value = '';
      document.getElementById('newQuotaPct').value = '';
      if (document.getElementById('newMemberEmail')) document.getElementById('newMemberEmail').value = '';
      if (document.getElementById('newMemberUsageSinceNow')) document.getElementById('newMemberUsageSinceNow').checked = false;
      showInvite(res.inviteUri, res.member.name);
      const created = lang === 'zh' ? '成员已创建，点击按钮即可复制接入命令' : 'Member created';
      showToast([created, usageStartHint(res.member.usageSince)].filter(Boolean).join(' · '));
      await loadAdmin();
      await fetchBoard({ silent: true });
    } catch (e) {
      if (errEl) errEl.textContent = e.message;
    }
  });
});
document.getElementById('savePrivacyBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('savePrivacyBtn');
  const msg = document.getElementById('privacyMsg');
  const nextCleanModeConfig = {};
  document.querySelectorAll('#cleanModeSwitchList input[data-cm-key]').forEach((inp) => {
    const key = inp.getAttribute('data-cm-key');
    if (key) nextCleanModeConfig[key] = Boolean(inp.checked);
  });
  await withBtnLoading(btn, async () => {
    try {
      const res = await adminReq('/api/admin/settings', {
        method: 'PATCH',
        body: JSON.stringify({
          boardAccessMode: document.getElementById('setAccessMode')?.value === 'cli-only' ? 'cli-only' : 'public',
          maskPublicEmail: Boolean(document.getElementById('setMaskEmail')?.checked),
          maskPublicIp: Boolean(document.getElementById('setMaskIp')?.checked),
          cleanModeConfig: nextCleanModeConfig,
        }),
      });
      if (typeof normalizeClientCleanModeConfig === 'function') {
        cleanModeConfig = normalizeClientCleanModeConfig(res?.settings?.cleanModeConfig || nextCleanModeConfig);
        applyCleanMode();
      }
      const txt = lang === 'zh' ? '✓ 已保存隐私与显示配置' : '✓ Saved privacy & display settings';
      if (msg) { msg.style.color = 'var(--good)'; msg.textContent = txt; }
      showToast(txt, 'ok');
      fetchBoard();
    } catch (e) {
      if (msg) { msg.style.color = 'var(--danger)'; msg.textContent = e.message; }
      showToast(e.message, 'err');
    }
  });
});

document.getElementById('saveSettingsBtn').addEventListener('click', async () => {
  const btn = document.getElementById('saveSettingsBtn');
  const nextViewKey = document.getElementById('setViewKey').value.trim();
  const msg = document.getElementById('settingsMsg');
  await withBtnLoading(btn, async () => {
    try {
      const saveRes = await adminReq('/api/admin/settings', {
        method: 'PATCH',
        body: JSON.stringify({
          boardTitle: document.getElementById('setBoardTitle').value.trim(),
          overQuotaAction: document.getElementById('setOverQuotaAction')?.value || 'notify',
          autoLockRequireFullSync: Boolean(document.getElementById('setAutoLockRequireFullSync')?.checked),
          unlimitedQuotaPools: [
            ...(document.getElementById('setUnlimitedGemini')?.checked ? ['gemini'] : []),
            ...(document.getElementById('setUnlimitedClaude')?.checked ? ['thirdParty'] : []),
          ],
          warnPct: Number(document.getElementById('setWarnPct').value),
          offlineAlertHours: Number(document.getElementById('setOfflineHrs').value),
          syncIntervalSeconds: Number(document.getElementById('setSyncInterval').value),
          timezoneOffsetMin: Number(document.getElementById('setTimezone').value),
          boardViewKey: nextViewKey,
          minClientVersion: (document.getElementById('setMinClientVer')?.value || '').trim(),
          deployHookUrl: (document.getElementById('setDeployHookUrl')?.value || '').trim(),
          ...(pendingClearDeployHookToken
            ? { clearDeployHookToken: true }
            : (document.getElementById('setDeployHookToken')?.value || '').trim()
              ? { deployHookToken: document.getElementById('setDeployHookToken').value.trim() }
              : {}),
        }),
      });
      pendingClearDeployHookToken = false;
      const dhTokInput = document.getElementById('setDeployHookToken');
      if (dhTokInput) {
        dhTokInput.value = '';
        dhTokInput.placeholder = saveRes?.settings?.deployHookTokenConfigured
          ? (lang === 'zh' ? '已保存 Token（留空保持不变，填新值可覆盖）' : 'Token saved (leave blank to keep)')
          : (lang === 'zh' ? '留空不传（若 Hook 需要 Bearer Token 再填）' : 'Optional Bearer token');
      }
      const dhClrBtn = document.getElementById('clearDeployHookTokenBtn');
      if (dhClrBtn) dhClrBtn.style.display = saveRes?.settings?.deployHookTokenConfigured ? 'inline-flex' : 'none';
      if (releaseCheckInfo && saveRes?.settings) {
        const savedHook = String(saveRes.settings.deployHookUrl || '').trim();
        releaseCheckInfo.deployHookConfigured = Boolean(savedHook);
        try {
          releaseCheckInfo.deployHookHost = savedHook ? new URL(savedHook).hostname : '';
        } catch {
          releaseCheckInfo.deployHookHost = '';
        }
      }
      const minVerInput = document.getElementById('setMinClientVer');
      if (minVerInput && saveRes?.settings) {
        minVerInput.value = saveRes.settings.minClientVersion || '';
      }
      syncMinClientVerUi();
      closeMinClientVerMenu(false);
      if (nextViewKey) {
        urlKey = nextViewKey;
        localStorage.setItem('agf_view_key', nextViewKey);
      }
      msg.style.color = 'var(--good)';
      msg.textContent = lang === 'zh' ? '已保存' : 'Saved';
      showToast(lang === 'zh' ? '配置已保存' : 'Settings saved');
      await fetchBoard({ silent: true });
    } catch (e) {
      msg.style.color = 'var(--danger)';
      msg.textContent = e.message;
    }
  });
});
document.getElementById('saveNotifyBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('saveNotifyBtn');
  const msg = document.getElementById('notifyMsg');
  await withBtnLoading(btn, async () => {
    try {
      await adminReq('/api/admin/settings', {
        method: 'PATCH',
        body: JSON.stringify({
          webhookType: document.getElementById('setWebhookType').value,
          webhookUrl: document.getElementById('setWebhookUrl').value.trim(),
        }),
      });
      if (msg) {
        msg.style.color = 'var(--good)';
        msg.textContent = lang === 'zh' ? '已保存' : 'Saved';
      }
      showToast(lang === 'zh' ? '通知设置已保存' : 'Notification settings saved');
    } catch (e) {
      if (msg) {
        msg.style.color = 'var(--danger)';
        msg.textContent = e.message;
      }
    }
  });
});
document.getElementById('syncPricingBtn')?.addEventListener('click', async () => {
  const btn = document.getElementById('syncPricingBtn');
  await withBtnLoading(btn, async () => {
    try {
      const res = await adminReq('/api/admin/pricing-sync', { method: 'POST', body: JSON.stringify({ source: 'auto' }) });
      showToast(
        lang === 'zh'
          ? '已从 ' + res.source + ' 同步 ' + res.count + ' 个模型最新单价'
          : 'Synced ' + res.count + ' model rates from ' + res.source,
      );
      await loadAdmin();
      await fetchBoard({ silent: true });
    } catch (e) {
      showToast(e.message, 'err');
    }
  });
});

document.getElementById('testWebhookBtn').addEventListener('click', async () => {
  const btn = document.getElementById('testWebhookBtn');
  const msg = document.getElementById('notifyMsg');
  await withBtnLoading(btn, async () => {
    try {
      const res = await adminReq('/api/admin/webhook-test', { method: 'POST' });
      if (msg) {
        msg.style.color = res.sent ? 'var(--good)' : 'var(--danger)';
        msg.textContent = res.sent ? (lang === 'zh' ? '测试通知已发送' : 'Test alert sent') : (res.error || res.reason || 'Failed');
      }
      if (res.sent) showToast(lang === 'zh' ? '测试通知已发送' : 'Test alert sent');
    } catch (e) {
      if (msg) {
        msg.style.color = 'var(--danger)';
        msg.textContent = e.message;
      }
    }
  });
});

let activeQtipAnchor = null;
let qtipHoverTimer = null;

function hideQuotaTip() {
  if (qtipHoverTimer) {
    clearTimeout(qtipHoverTimer);
    qtipHoverTimer = null;
  }
  activeQtipAnchor = null;
  const card = document.getElementById('agfTipCard');
  if (card) {
    card.classList.remove('open');
    card.setAttribute('aria-hidden', 'true');
  }
}

function showQuotaTipFor(anchorEl) {
  const card = document.getElementById('agfTipCard');
  if (!card || !anchorEl) return;
  const mid = anchorEl.getAttribute('data-meter-mid');
  if (!mid || typeof buildQuotaTipHtml !== 'function') return;
  const html = buildQuotaTipHtml(mid);
  if (!html) return;
  activeQtipAnchor = anchorEl;
  card.innerHTML = html;
  const rect = anchorEl.getBoundingClientRect();
  const cw = card.offsetWidth || 304;
  const ch = card.offsetHeight || 180;
  const pad = 12;
  const gap = 8;
  let left = rect.left + (rect.width - cw) / 2;
  left = Math.max(pad, Math.min(window.innerWidth - cw - pad, left));
  const spaceBelow = window.innerHeight - rect.bottom;
  const spaceAbove = rect.top;
  let top = rect.bottom + gap;
  if (spaceBelow < ch + pad && spaceAbove > spaceBelow) {
    top = Math.max(pad, rect.top - ch - gap);
  } else {
    top = Math.min(window.innerHeight - ch - pad, top);
  }
  card.style.left = Math.round(left) + 'px';
  card.style.top = Math.round(top) + 'px';
  card.classList.add('open');
  card.setAttribute('aria-hidden', 'false');
}

const memberRowsTipEl = document.getElementById('memberRows');
memberRowsTipEl?.addEventListener('mouseover', (e) => {
  const box = e.target.closest('.meter-box[data-meter-mid]');
  if (!box) return;
  if (activeQtipAnchor === box) return;
  if (qtipHoverTimer) clearTimeout(qtipHoverTimer);
  qtipHoverTimer = setTimeout(() => {
    qtipHoverTimer = null;
    showQuotaTipFor(box);
  }, 85);
});
memberRowsTipEl?.addEventListener('mouseout', (e) => {
  const box = e.target.closest('.meter-box[data-meter-mid]');
  if (!box) return;
  if (e.relatedTarget && box.contains(e.relatedTarget)) return;
  hideQuotaTip();
});
memberRowsTipEl?.addEventListener('click', hideQuotaTip);
window.addEventListener('scroll', hideQuotaTip, { passive: true, capture: true });
window.addEventListener('resize', hideQuotaTip, { passive: true });

applyI18n();
scheduleAutoRefresh();
fetchBoard();`;
