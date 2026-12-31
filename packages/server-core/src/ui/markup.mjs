// Dashboard HTML body shell: topbar, KPI strip, workspace panes, modals, and toast container.

import { SERVER_VERSION } from '../http-utils.mjs';

export function renderBodyMarkup({ safeTitle, faviconSvg, serverVersion = SERVER_VERSION }) {
  return `<body>
<svg aria-hidden="true" width="0" height="0" style="position:absolute;width:0;height:0;overflow:hidden">
  <defs>
    <clipPath id="agfGemClip"><path d="M12 1.5C12.7 7.6 16.4 11.3 22.5 12C16.4 12.7 12.7 16.4 12 22.5C11.3 16.4 7.6 12.7 1.5 12C7.6 11.3 11.3 7.6 12 1.5Z"/></clipPath>
    <radialGradient id="agfGemTop" cx="50%" cy="10%" r="55%"><stop offset="0%" stop-color="#EA4335"/><stop offset="100%" stop-color="#EA4335" stop-opacity="0"/></radialGradient>
    <radialGradient id="agfGemLeft" cx="10%" cy="50%" r="55%"><stop offset="0%" stop-color="#FBBC04"/><stop offset="100%" stop-color="#FBBC04" stop-opacity="0"/></radialGradient>
    <radialGradient id="agfGemBot" cx="50%" cy="90%" r="55%"><stop offset="0%" stop-color="#34A853"/><stop offset="100%" stop-color="#34A853" stop-opacity="0"/></radialGradient>
    <radialGradient id="agfGemRight" cx="90%" cy="50%" r="65%"><stop offset="0%" stop-color="#4285F4"/><stop offset="100%" stop-color="#4285F4" stop-opacity="0"/></radialGradient>
  </defs>
</svg>
<div class="top-progress" id="topProgress" aria-hidden="true"><div class="top-progress-bar"></div></div>
<header class="topbar">
  <div class="brand-cluster">
    <div class="brand-mark" aria-hidden="true">${faviconSvg}</div>
    <h1 class="brand-title" id="boardTitle">${safeTitle}</h1>
    <button type="button" class="version-pill mono" id="boardVersionBadge" title="当前版本 v${serverVersion} · 点击查看更新方式">v${serverVersion}</button>
    <span class="sync-pill">
      <span class="sync-dot" id="syncDot"></span>
      <span id="updatedLine">--:--</span>
      <span class="sync-sep" aria-hidden="true">·</span>
      <select class="refresh-select" id="autoRefreshSelect" data-compact="true" aria-label="自动刷新间隔" title="自动刷新间隔">
        <option value="5">5s</option>
        <option value="10">10s</option>
        <option value="15">15s</option>
        <option value="30">30s</option>
        <option value="60">1m</option>
        <option value="120" selected>2m</option>
        <option value="300">5m</option>
        <option value="0">关闭</option>
      </select>
      <button class="icon-refresh" id="refreshBtn" title="Refresh" aria-label="Refresh">
        <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M13.5 8A5.5 5.5 0 1 1 11.9 4.1M13.5 2.5V5.2H10.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      </button>
    </span>
  </div>

  <div class="header-controls">
    <div class="range-picker" id="rangePicker">
      <button type="button" class="range-trigger" id="rangeTrigger" aria-haspopup="dialog" aria-expanded="false">
        <svg class="range-ico" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <rect x="2" y="3.2" width="12" height="10.8" rx="2" stroke="currentColor" stroke-width="1.4"/>
          <path d="M2 6.5H14M5.3 1.8V4.2M10.7 1.8V4.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
        </svg>
        <span class="range-label" id="rangeLabel">今日</span>
        <span class="range-dates mono" id="rangeDates"></span>
        <svg class="range-chev" width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M4.5 6.5L8 10L11.5 6.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      </button>
      <div class="range-popover" id="rangePopover" role="dialog" aria-label="Date range">
        <div class="range-presets" id="periodPresets">
          <div class="range-presets-title" id="rangePresetsTitle">快捷范围</div>
          <button type="button" data-p="today" class="active" data-i18n="today">今日</button>
          <button type="button" data-p="yesterday" id="presetYesterdayBtn">昨日</button>
          <button type="button" data-p="7d" data-i18n="week">近 7 天</button>
          <button type="button" data-p="cycle" data-i18n="cycle">本周期</button>
          <button type="button" data-p="30d" data-i18n="days30">30 天</button>
        </div>
        <div class="range-cal">
          <div class="cal-head">
            <button type="button" class="cal-nav-btn" id="calPrevBtn" aria-label="Previous month">‹</button>
            <span class="cal-month-title mono" id="calMonthTitle"></span>
            <button type="button" class="cal-nav-btn" id="calNextBtn" aria-label="Next month">›</button>
          </div>
          <div class="cal-weekdays" id="calWeekdays"></div>
          <div class="cal-days" id="calDays"></div>
          <div class="cal-foot">
            <span class="cal-summary mono" id="calSummary"></span>
            <button type="button" class="btn btn-primary btn-sm" id="calApplyBtn">应用</button>
          </div>
        </div>
      </div>
    </div>
    <div class="seg-group" id="sourceFilter">
      <button data-src="all" class="active" data-i18n="srcAll">全部</button>
      <button data-src="desktop" data-i18n="srcIde">桌面 IDE</button>
      <button data-src="cli">CLI</button>
      <button data-src="orca" hidden>Orca</button>
      <button data-src="t3code" hidden>T3 Code</button>
      <button data-src="acp" hidden>ACP</button>
    </div>
  </div>
</header>

<main class="shell" id="app">
  <!-- Optional Single-Line Reconciliation Notice -->
  <div class="callout" id="reconcileBanner"></div>
  <div class="callout" role="status" id="coverageBanner"></div>
  <div class="callout" role="status" id="myStatusBanner"></div>

  <!-- Row 1: Aligned 2-Column Top Strip (Master Quota matches Left Panel · Family Usage matches Right Column) -->
  <section class="kpi-grid">
    <button type="button" class="kpi-card clickable" id="masterQuotaBtn" data-cm="kpiMaster">
      <div class="kpi-head">
        <span class="kpi-head-main">
          <span id="kpiMasterTitle" data-i18n="kpiMaster">主号订阅额度</span>
          <span id="kpiMasterAcct" class="kpi-head-acct mono" hidden></span>
          <span id="kpiMasterTier" class="mq-tier-pill" hidden></span>
        </span>
        <span id="kpiMasterMeta" class="mono" style="font-size:11px;color:var(--primary)" data-i18n="bindMasterLink">立即同步</span>
      </div>
      <div id="kpiMasterBody">
        <div class="kpi-val-row"><div class="kpi-val">—</div></div>
      </div>
      <div class="kpi-sub mono" id="kpiMasterSub"></div>
    </button>

    <div class="kpi-card" data-cm="kpiTotal">
      <div class="kpi-head">
        <span id="heroEyebrow" data-i18n="heroSpend">今日家庭组总用量</span>
        <span class="mono" id="heroPacingReset" style="color:var(--muted)"></span>
      </div>
      <div class="kpi-val-row">
        <div class="kpi-val" id="heroTotalUsd">0 Tokens</div>
        <span class="delta-badge mono" id="heroDeltaBadge" style="display:none"></span>
      </div>
      <div class="kpi-sub mono" id="heroCapContext"></div>
    </div>
  </section>

  <details class="weekly-forecast" id="weeklyForecast" hidden>
    <summary id="weeklyForecastSummary"></summary>
    <div id="weeklyForecastBody"></div>
  </details>

  <details class="weekly-forecast" id="billingEstimate" hidden>
    <summary id="billingEstimateSummary"></summary>
    <div id="billingEstimateBody"></div>
  </details>

  <!-- Row 2: Left Member Ledger + Right Telemetry Stack -->
  <section class="workspace-grid">
    <div class="panel-card">
      <div class="panel-load-line" aria-hidden="true"></div>
      <div class="panel-head">
        <div class="panel-title-wrap">
          <h2 class="panel-h2" data-i18n="membersPanelTitle">成员配额与已上报用量</h2>
          <span class="panel-caption" id="rulesLine"></span>
        </div>
        <span class="panel-caption ribbon-head-note" id="shareRibbonCaption"></span>
      </div>
      <div class="ribbon-strip" id="ribbonStrip">
        <div class="ribbon-track" id="shareRibbon"></div>
        <div class="legend-list" id="shareLegend"></div>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr id="memberTableHead">
              <th class="sortable" data-sort="active"><span data-i18n="colMember">家庭成员</span><span class="sort-ind"></span></th>
              <th class="col-cap sortable" data-sort="cap"><span data-i18n="colCap">分配份额与进度</span><span class="sort-ind"></span></th>
              <th class="col-share c sortable active-sort" data-sort="usd"><span data-i18n="colUsd">已上报用量占比</span><span class="sort-ind">↓</span></th>
              <th class="col-tok c sortable" data-sort="tokens"><span data-i18n="colTokens">Tokens / 轮次</span><span class="sort-ind"></span></th>
              <th class="col-model c" data-i18n="colMix">主要模型与端</th>
            </tr>
          </thead>
          <tbody id="memberRows"></tbody>
        </table>
      </div>
    </div>

    <div class="telemetry-col">
      <div class="telemetry-kpi-row">
        <div class="kpi-card" data-cm="kpiQuota">
          <div class="kpi-head">
            <span data-i18n="kpiQuota">配额状态</span>
            <span class="mono" id="kpiSeatsBadge">0 / 6</span>
          </div>
          <div class="kpi-val-row" id="kpiQuotaMain"></div>
          <div class="kpi-sub" id="kpiQuotaSub"></div>
        </div>

        <div class="kpi-card" data-cm="kpiCache">
          <div class="kpi-head">
            <span data-i18n="kpiCache">缓存命中与端侧</span>
            <span class="mono" id="kpiClientSplit"></span>
          </div>
          <div class="kpi-val-row">
            <div class="kpi-val" id="kpiCacheVal">—</div>
          </div>
          <div class="kpi-sub mono" id="kpiCacheSub"></div>
        </div>
      </div>

      <div class="panel-card" data-cm="chart">
        <div class="panel-load-line" aria-hidden="true"></div>
        <div class="panel-head">
          <div style="display:flex;align-items:center;gap:4px 8px;flex-wrap:wrap;min-width:0">
            <h2 class="panel-h2" id="chartHeading" data-i18n="hourlyTitle">最近 24 小时用量占比节律</h2>
            <button type="button" id="telemetryFocusChip" class="focus-chip" style="display:none"></button>
          </div>
          <div class="seg-group" id="chartModeTabs">
            <button data-mode="hourly" class="active" data-i18n="chart24h">24 小时</button>
            <button data-mode="daily" data-i18n="chartDaily">按日走势</button>
          </div>
        </div>
        <div class="panel-body">
          <div class="svg-wrap">
            <div class="chart-tip mono" id="chartTip"></div>
            <svg class="svg-chart" id="hourlyChart" viewBox="0 0 560 150"></svg>
          </div>
        </div>
      </div>

      <div class="panel-card" data-cm="models">
        <div class="panel-head">
          <h2 class="panel-h2" data-i18n="modelTitle">模型使用占比</h2>
          <span class="panel-caption" id="modelSubCaption" data-i18n="modelSub">三级缓存定价 · 金额仅作参考</span>
        </div>
        <div class="panel-body">
          <div class="model-list" id="modelList"></div>
          <div id="tokenMixBar"></div>
        </div>
      </div>
    </div>
  </section>

  <footer class="foot" data-cm="footer">
    <span data-i18n="privacyNote">客户端在本机识别账号。看板接收用量、额度及设备与账号校验信息，不接收对话、代码、文件路径或 Google 凭据。</span>
    <span class="foot-right mono">
      <a class="foot-link" id="footerGithubLink" href="https://github.com/xy-tuoren/agy-family" target="_blank" rel="noopener noreferrer">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/>
        </svg>
        <span>GitHub</span>
      </a>
      <span aria-hidden="true">·</span>
      <span id="footerVersion">agy-family v${serverVersion} · MIT</span>
    </span>
  </footer>
</main>

<div class="header-actions" role="toolbar" aria-label="Quick actions">
  <button type="button" class="btn dock-btn dock-btn-primary" id="adminBtn" data-tip="家庭组管理" title="家庭组管理" aria-label="家庭组管理">
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="1.8"/>
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c0 .69.4 1.31 1.02 1.6.16.07.33.11.49.11H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>
    </svg>
    <span class="sr-only" data-i18n="admin">家庭组管理</span>
  </button>
  <div class="dock-group">
    <button type="button" class="btn btn-ghost dock-btn" id="guideBtn" data-tip="加入指南" title="加入指南" aria-label="加入指南">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H12v17H6.5A2.5 2.5 0 0 0 4 22V5.5Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>
        <path d="M20 5.5A2.5 2.5 0 0 0 17.5 3H12v17h5.5a2.5 2.5 0 0 1 2.5 2V5.5Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>
      </svg>
      <span class="sr-only" data-i18n="guideBtn">加入指南</span>
    </button>
    <button type="button" class="btn btn-ghost dock-btn" id="exportCsvBtn" data-tip="导出 CSV" title="导出 CSV" aria-label="导出 CSV">
      <svg width="18" height="18" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M8 2.5V10M8 10L5 7.2M8 10L11 7.2M2.5 11.5V12.8C2.5 13.2 2.8 13.5 3.2 13.5H12.8C13.2 13.5 13.5 13.2 13.5 12.8V11.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
      <span class="sr-only" data-i18n="exportCsv">导出 CSV</span>
    </button>
    <button type="button" class="btn btn-ghost dock-btn" id="cleanModeBtn" data-tip="切换为清爽模式" title="切换为清爽模式" aria-label="切换为清爽模式" aria-pressed="false">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <rect x="4" y="4" width="16" height="16" rx="3" stroke="currentColor" stroke-width="1.7"/>
        <path d="M4 10H20M10 10V20" stroke="currentColor" stroke-width="1.6"/>
      </svg>
      <span class="sr-only" id="cleanModeBtnLabel">清爽</span>
    </button>
    <button type="button" class="btn btn-ghost dock-btn" id="langBtn" data-tip="Switch to English" title="Switch to English" aria-label="Switch to English">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.7"/>
        <path d="M3.5 9h17M3.5 15h17M12 3a13.5 13.5 0 0 0 0 18M12 3a13.5 13.5 0 0 1 0 18" stroke="currentColor" stroke-width="1.5"/>
      </svg>
      <span class="sr-only" id="langBtnLabel">EN</span>
    </button>
    <button type="button" class="btn btn-ghost dock-btn" id="themeBtn" data-tip="切换主题" title="切换主题" aria-label="Toggle theme"></button>
  </div>
</div>

<!-- Onboarding Guide Modal -->
<div class="overlay" id="guideOverlay" role="dialog" aria-modal="true" aria-labelledby="guideModalTitle">
  <div class="modal-card">
    <div class="modal-head">
      <h2 id="guideModalTitle" data-i18n="guideTitle">30 秒加入家庭组</h2>
      <button class="btn btn-ghost btn-icon" id="closeGuide" title="Close" aria-label="Close">✕</button>
    </div>
    <div id="guideBody"></div>
  </div>
</div>

<!-- Board & CLI Upgrade Modal -->
<div class="overlay" id="upgradeOverlay" role="dialog" aria-modal="true" aria-labelledby="upgradeModalTitle">
  <div class="modal-card upg-modal-card">
    <div class="modal-head">
      <h2 id="upgradeModalTitle">版本与更新</h2>
      <button class="btn btn-ghost btn-icon" id="closeUpgrade" title="Close" aria-label="Close">✕</button>
    </div>
    <div id="upgradeBody"></div>
  </div>
</div>

<!-- Cursor Settings-Style 2-Pane Family Manager Modal -->
<div class="overlay" id="adminOverlay" role="dialog" aria-modal="true" aria-labelledby="adminActiveTitle">
  <div class="settings-modal is-locked" id="adminModal">
    <aside class="settings-sidebar" id="adminSidebar">
      <div class="sidebar-main">
        <div class="sidebar-head">
          <div class="sidebar-title" data-i18n="adminPanel">家庭组管理</div>
          <div class="sidebar-sub mono" id="memberSeatsHint">Google Family · max 6</div>
        </div>
        <nav class="sidebar-nav" id="adminTabs">
          <button data-tab="members" class="active"><span data-i18n="tabMembers">家庭成员</span></button>
          <button data-tab="master"><span data-i18n="tabMaster">主号订阅</span></button>
          <button data-tab="snapshots"><span data-i18n="tabSnapshots">历史用量快照</span></button>
          <button data-tab="billing"><span data-i18n="tabBilling">月费结算</span></button>
          <button data-tab="rules"><span data-i18n="tabRules">配额与规则</span></button>
          <button data-tab="notify"><span data-i18n="tabNotify">通知设置</span></button>
          <button data-tab="privacy"><span data-i18n="tabPrivacy">访问与隐私</span></button>
          <button data-tab="audit"><span data-i18n="tabAudit">防篡改审计</span></button>
        </nav>
      </div>
      <div class="sidebar-foot">
        <button type="button" class="btn btn-sm sidebar-lock-btn" id="adminLockBtn" style="display:none">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <rect x="3.2" y="7.2" width="9.6" height="6.6" rx="1.8" stroke="currentColor" stroke-width="1.4"/>
            <path d="M5.4 7.2V5.1a2.6 2.6 0 0 1 5.2 0v2.1" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
          </svg>
          <span data-i18n="lock">锁定退出</span>
        </button>
        <button type="button" class="sidebar-ver mono" id="adminSidebarVersion" title="点击查看版本与更新">v${serverVersion}</button>
      </div>
    </aside>

    <div class="settings-main">
      <div class="settings-topbar">
        <span class="settings-pane-title" id="adminActiveTitle" data-i18n="adminPanel">家庭组管理</span>
        <button class="btn btn-ghost btn-icon" id="closeAdmin" title="Close" aria-label="Close">✕</button>
      </div>

      <div id="adminAuthBox" class="settings-body">
        <div class="admin-auth-card">
          <div style="font-size:15px;font-weight:600;margin-bottom:6px" data-i18n="unlockHead">解锁家庭组管理控制台</div>
          <div style="font-size:12.5px;color:var(--muted);margin-bottom:14px" data-i18n="adminKeyLbl">输入部署时生成的管理员密钥 (AGY_FAMILY_ADMIN_KEY)</div>
          <div class="field">
            <input type="password" id="adminKeyInput" class="mono" placeholder="adm_..." />
          </div>
          <button class="btn btn-primary" id="adminLoginBtn" data-i18n="unlock">解锁控制台</button>
          <div id="adminAuthErr" class="msg-line" style="color:var(--danger)"></div>
        </div>
      </div>

      <div id="adminLoadingBox" class="admin-loading-box" role="status" aria-live="polite">
        <span class="inline-spin" aria-hidden="true"></span>
        <span id="adminLoadingText">正在加载家庭组管理数据...</span>
      </div>

      <div id="adminContent" class="settings-body" style="display:none">
        <!-- Tab 1: Members -->
        <div class="tab-pane active" id="pane-members">
          <div class="sec-h" data-i18n="addMember">添加家庭成员</div>
          <div class="row-2">
            <div class="field"><label data-i18n="name">成员姓名 / 昵称</label><input id="newMemberName" placeholder="如：小明" /></div>
            <div class="field">
              <label data-i18n="roleLbl">家庭组角色</label>
              <select id="newMemberRole">
                <option value="member" data-i18n="roleMember">家庭成员</option>
                <option value="manager" data-i18n="roleManager">家庭组管理员</option>
              </select>
            </div>
          </div>
          <div class="row-2">
            <div class="field">
              <label data-i18n="color">标识色</label>
              <div class="color-row">
                <div class="color-dots" id="colorPresets">
                  <button type="button" class="color-dot active" data-pick-color="#f54e00" style="background:#f54e00" aria-label="Cursor Orange"></button>
                  <button type="button" class="color-dot" data-pick-color="#1f8a65" style="background:#1f8a65" aria-label="Emerald"></button>
                  <button type="button" class="color-dot" data-pick-color="#3b7dd8" style="background:#3b7dd8" aria-label="Cobalt"></button>
                  <button type="button" class="color-dot" data-pick-color="#8b5cf6" style="background:#8b5cf6" aria-label="Violet"></button>
                  <button type="button" class="color-dot" data-pick-color="#c08532" style="background:#c08532" aria-label="Gold"></button>
                  <button type="button" class="color-dot" data-pick-color="#cf2d56" style="background:#cf2d56" aria-label="Crimson"></button>
                </div>
                <span class="color-sep"></span>
                <span class="color-custom" title="Custom color"><input id="newMemberColor" type="color" value="#f54e00" /></span>
              </div>
            </div>
            <div class="field">
              <div class="quota-field-head">
                <label for="newQuotaPct" data-i18n="quotaPctLbl">配额比例 (%)</label>
                <button type="button" class="quota-fill-btn mono" id="newQuotaMaxBtn" style="display:none"></button>
              </div>
              <input id="newQuotaPct" class="mono" type="number" min="0" max="100" step="0.5" placeholder="留空自动均分 · 0 = 仅网页端不分配" />
              <div class="quota-live-hint mono" id="newQuotaLiveHint"></div>
            </div>
          </div>
          <div class="field">
            <label data-i18n="emailLbl">家庭组 Google 邮箱（选填 · 默认在看板展示，可在规则中开启脱敏遮挡；切其他号自动免计）</label>
            <input id="newMemberEmail" class="mono" type="email" autocomplete="off" placeholder="如：alice@gmail.com（留空则不校验账号，服务端绝不存明文）" />
          </div>
          <label class="quota-unlock-check">
            <input type="checkbox" id="newMemberUsageSinceNow" />
            <span data-i18n="newMemberUsageSinceNowLbl">从当前小时起计，可能包含本小时内早于入组的用量</span>
          </label>
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <button class="btn btn-primary" id="createMemberBtn" data-i18n="genInvite">创建成员并生成邀请码</button>
            <span id="quotaAllocHint" class="mono" style="font-size:11.5px;color:var(--muted)"></span>
            <span id="createMemberErr" style="font-size:12px;color:var(--danger)"></span>
          </div>
          <div id="newInviteOut" style="display:none" class="invite-box mono"></div>

          <div class="sec-h" data-i18n="memberList">已添加成员</div>
          <div id="adminQuotaSummaryBar" class="quota-budget-box" style="display:none"></div>
          <div id="adminMemberList"></div>
        </div>

        <!-- Tab 2: Master Subscription Quota -->
        <div class="tab-pane" id="pane-master">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px;flex-wrap:wrap">
            <div class="sec-h" data-i18n="masterQuotaHead" style="margin:0">订阅额度与采集时间</div>
            <button type="button" class="btn btn-sm btn-danger" id="clearMasterQuotaBtn" style="display:none" data-i18n="clearMasterQuota">清除记录</button>
          </div>
          <div id="adminMasterQuotaView"></div>

          <details class="rules-note-bar" id="cycleFloorDetails" style="display:none;margin:10px 0 12px">
            <summary>
              <span data-i18n="cycleFloorSummary">官方中途重置兜底：手动标记本轮周池起算时间（不删历史用量）</span>
              <span class="rules-note-more" data-i18n="rulesNoteMore">说明</span>
            </summary>
            <div style="margin-top:8px">
              <div style="font-size:12px;color:var(--muted);line-height:1.55;margin-bottom:8px" data-i18n="cycleFloorHint">
                若 Google 在周周期中途临时回满额度但保留旧重置时间，系统会自动识别显著回弹；如遇未捕获的官方重置，可在此指定本轮周池分摊的起算时间，不删除任何历史记录。
              </div>
              <div class="row-2" style="align-items:end">
                <div class="field" style="margin-bottom:0">
                  <label for="cycleFloorPool" data-i18n="cycleFloorPoolLbl">目标周池</label>
                  <select id="cycleFloorPool">
                    <option value="gemini-weekly" data-i18n="cycleFloorOptGemini">Gemini 周池</option>
                    <option value="3p-weekly" data-i18n="cycleFloorOptClaude">Claude 周池</option>
                    <option value="all" data-i18n="cycleFloorOptAll">Gemini + Claude 双池</option>
                  </select>
                </div>
                <div class="field" style="margin-bottom:0">
                  <label for="cycleFloorAt" data-i18n="cycleFloorAtLbl">起算时间（看板时区）</label>
                  <input id="cycleFloorAt" class="mono" type="datetime-local" />
                </div>
              </div>
              <div style="display:flex;align-items:center;gap:8px;margin-top:8px;flex-wrap:wrap">
                <button type="button" class="btn btn-sm btn-primary" id="saveCycleFloorBtn" data-i18n="saveCycleFloorBtn">设为本轮起点</button>
                <button type="button" class="btn btn-sm" id="setCycleFloorNowBtn" data-i18n="setCycleFloorNowBtn">从现在起算</button>
                <button type="button" class="btn btn-sm" id="clearCycleFloorBtn" data-i18n="clearCycleFloorBtn">恢复默认周期</button>
              </div>
            </div>
          </details>

          <div class="mq-refresh-row">
            <div class="sec-h" data-i18n="masterQuickSyncHead" style="margin:0">刷新订阅额度</div>
            <button type="button" class="btn btn-primary btn-sm" id="requestQuotaRefreshBtn" data-i18n="requestQuotaRefresh">请求主号刷新</button>
          </div>
          <div id="quotaRefreshState" role="status" aria-live="polite"></div>
          <div class="guide-card" style="margin-bottom:0">
            <div style="font-size:12px;color:var(--body);line-height:1.55" id="masterCliGuideDesc">
              主号设备下次同步时领取刷新请求，10 分钟内有效。也可以在已绑定的主号或成员电脑上运行下方命令。
            </div>
            <div style="display:flex;align-items:center;gap:8px;margin-top:8px">
              <div class="code-block mono" style="flex:1;margin:0" id="masterCliCmd">agy-family sync --refresh-quota</div>
              <button type="button" class="btn" id="copyMasterCmdBtn" style="flex-shrink:0" data-i18n="copyCmd">复制</button>
            </div>
          </div>
        </div>

        <!-- Tab 2b: Weekly Usage Snapshots & Monthly True Shares -->
        <div class="tab-pane" id="pane-snapshots">
          <div class="wk-snap-top">
            <div class="wk-snap-top-left">
              <div class="sec-h" id="adminSnapshotsHeading" data-i18n="snapshotsHead" style="margin:0">每周池用量快照</div>
              <span class="ntag ntag-gray mono" id="adminSnapshotsCount" style="display:none"></span>
            </div>
            <div class="wk-snap-top-right">
              <div id="adminSnapshotsViewTabs"></div>
              <div id="adminSnapshotsPoolTabs"></div>
            </div>
          </div>
          <div class="wk-snap-intro" id="adminSnapshotsIntro" data-i18n="snapshotsIntro">
            系统在每次周额度重置前自动封存 Gemini 与 Claude 各池成员消耗比例；可回看每周明细，或任选一周一键反向生成配额。
          </div>
          <div id="adminMonthlyWeightBar" class="mo-weight-bar" style="display:none"></div>
          <div id="adminSnapshotsList" class="wk-snap-list"></div>
        </div>

        <div class="tab-pane" id="pane-billing">
          <form id="billingSettings" class="settings-group">
            <label class="setting-row setting-switch-row" for="billingEnabled">
              <span class="setting-row-copy">
                <span class="setting-row-title" data-i18n="billingEnable">启用本期预计应摊</span>
                <span class="setting-row-desc" data-i18n="billingHint">所有可查看看板的人都能看到预计金额。按全部来源的模型参考价分摊，不影响配额或自动锁。</span>
              </span>
              <span class="agf-switch">
                <input type="checkbox" role="switch" id="billingEnabled" class="agf-switch-input" />
                <span class="agf-switch-track" aria-hidden="true"><span class="agf-switch-thumb"></span></span>
              </span>
            </label>
            <div class="billing-fields">
              <div class="field">
                <label for="billingFee" data-i18n="billingFeeLbl">固定月费</label>
                <input id="billingFee" class="mono" type="number" min="0" step="0.01" required />
              </div>
              <div class="field">
                <label for="billingCurrency" data-i18n="billingCurrencyLbl">币种</label>
                <select id="billingCurrency"><option>USD</option><option>CNY</option><option>EUR</option><option>JPY</option></select>
              </div>
              <div class="field">
                <label for="billingDay" data-i18n="billingDayLbl">每月起始日</label>
                <input id="billingDay" class="mono" type="number" min="1" max="31" step="1" required />
              </div>
            </div>
            <div class="settings-inline-hint" data-i18n="billingDayHint">按看板时区的零点切换，短月取月末。起始日也用于月度额度上限。待确认账单采用当前月费和参考价。</div>
            <div class="billing-actions">
              <button type="submit" class="btn btn-primary" id="billingSave" data-i18n="billingSave">保存月费设置</button>
              <span class="msg-line" id="billingSaveMsg" role="status"></span>
            </div>
          </form>
          <section class="billing-history">
            <div class="sec-h" data-i18n="billingHistory">历史账单</div>
            <div class="billing-actions">
              <div class="field billing-selector">
                <label for="billingPeriod" data-i18n="billingSelect">已结束的账期</label>
                <select id="billingPeriod"></select>
              </div>
              <button type="button" class="btn" id="billingReload" data-i18n="billingRefresh">刷新</button>
            </div>
            <div id="billingStatus" class="msg-line" role="status"></div>
            <div id="billingStatement"></div>
            <div class="billing-actions">
              <button type="button" class="btn btn-primary" id="billingConfirm" data-i18n="billingConfirm" hidden>确认并冻结账单</button>
              <button type="button" class="btn" id="billingExport" data-i18n="billingExport" hidden>导出已确认账单 CSV</button>
            </div>
          </section>
        </div>

        <!-- Tab 3: Rules & Notifications -->
        <div class="tab-pane" id="pane-rules">
          <details class="rules-note-bar" id="rulesNoteDetails">
            <summary>
              <span class="rules-note-summary-main">
                <svg class="rules-note-ico" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <circle cx="8" cy="8" r="6.2" stroke="currentColor" stroke-width="1.4"/>
                  <path d="M8 7.2V11M8 4.9V5.1" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
                </svg>
                <span id="rulesNoteSummary" data-i18n="rulesNoteShort">Google 家庭组最多 6 人 · 总额 100% · 支持 0% 仅网页端成员</span>
              </span>
              <span class="rules-note-toggle" data-i18n="rulesNoteMore">规则说明</span>
            </summary>
            <div class="rules-note-body" data-i18n="rulesNote">
              遵循 Google 家庭组规则（最多 6 人：1 位主号 + 最多 5 位家庭成员）。成员总额 100%：支持手动指定单人比例，未指定成员自动继承剩余份额；可将仅享受网页端（如 Gemini Web / Google One）、不含 Antigravity 额度的成员设为 0%，不占共享池份额且不阻断校准，一旦误用 Antigravity 将立即标红超额。限额随主号周额度重置自动归零，历史用量永久保留。
            </div>
          </details>

          <section class="settings-section">
            <div class="settings-section-head" data-i18n="secGeneralSync">基础与同步</div>
            <div class="settings-group">
              <div class="settings-grid-general">
                <div class="field" style="margin:0">
                  <label for="setBoardTitle" data-i18n="boardNameLbl">家庭组看板名称</label>
                  <input id="setBoardTitle" />
                </div>
                <div class="field" style="margin:0">
                  <label for="setSyncInterval" data-i18n="syncIntervalLbl">组员同步间隔</label>
                  <div class="input-unit-wrap">
                    <input id="setSyncInterval" class="mono" type="number" min="15" max="3600" step="1" />
                    <span class="input-unit" data-i18n="secUnit">秒</span>
                  </div>
                </div>
              </div>
              <div class="settings-inline-hint" id="syncIntervalHint" data-i18n="syncIntervalHint">Stop hook 与 sync --watch 共用（最低 15 秒）。用量和订阅额度同一次上传，未同步前默认 180 秒。</div>
            </div>
          </section>

          <section class="settings-section">
            <div class="settings-section-head" data-i18n="overQuotaActionLbl">超额客户端管控策略（IDE / App / CLI 生效）</div>
            <div class="settings-group">
              <input type="hidden" id="setOverQuotaAction" value="notify" />
              <div class="policy-grid" id="overQuotaActionGrid" role="radiogroup" aria-label="超额客户端管控策略">
                <button type="button" class="policy-card" role="radio" aria-checked="false" data-policy="notify">
                  <span class="policy-card-head">
                    <span class="policy-card-title" data-i18n="policyNotifyTitle">仅提醒通知</span>
                    <span class="policy-radio-dot" aria-hidden="true"></span>
                  </span>
                  <span class="policy-card-desc" data-i18n="policyNotifyDesc">超额发提醒，不自动拦截</span>
                </button>
                <button type="button" class="policy-card" role="radio" aria-checked="false" data-policy="auto-lock">
                  <span class="policy-card-head">
                    <span class="policy-card-title" data-i18n="policyAutoLockTitle">超额自动锁</span>
                    <span class="policy-tag" data-i18n="recommendedTag">推荐</span>
                    <span class="policy-radio-dot" aria-hidden="true"></span>
                  </span>
                  <span class="policy-card-desc" data-i18n="policyAutoLockDesc">客户端自动拦截，重置自动恢复</span>
                </button>
                <button type="button" class="policy-card" role="radio" aria-checked="false" data-policy="manual-lock">
                  <span class="policy-card-head">
                    <span class="policy-card-title" data-i18n="policyManualLockTitle">仅手动锁定</span>
                    <span class="policy-radio-dot" aria-hidden="true"></span>
                  </span>
                  <span class="policy-card-desc" data-i18n="policyManualLockDesc">仅拦截管理员手动锁定的成员</span>
                </button>
              </div>
              <div id="autoLockFullSyncRow" hidden>
                <label class="setting-row setting-switch-row" for="setAutoLockRequireFullSync">
                  <span class="setting-row-copy">
                    <span class="setting-row-title" data-i18n="autoLockFullSyncLbl">用量同步核实后再自动锁定</span>
                    <span class="setting-row-desc" data-i18n="autoLockFullSyncDesc">仅限订阅模式。开启后，暂估超额只提醒，Gemini 和 Claude 分别核实。设备长期离线会推迟该池的自动锁定，不影响手动锁定和独立费用上限。</span>
                  </span>
                  <span class="agf-switch">
                    <input type="checkbox" role="switch" id="setAutoLockRequireFullSync" class="agf-switch-input" />
                    <span class="agf-switch-track" aria-hidden="true"><span class="agf-switch-thumb"></span></span>
                  </span>
                </label>
              </div>
              <div class="settings-inline-hint" data-i18n="overQuotaActionHint">仅作用于家庭组绑定账号（切个人号自动放行、主号/管理员默认豁免）；双池订阅模式下单池超额（如 Claude）仅暂停该池模型，切回仍有额度的池子（如 Gemini）可继续使用；锁定期间收到用量上报会提示核实，可能包含锁前补报或在途任务。</div>
            </div>
          </section>

          <section class="settings-section">
            <div class="settings-section-head" data-i18n="unlimitedPoolsLbl">不限量周池（仅订阅模式）</div>
            <div class="settings-group settings-group-list">
              <label class="setting-row setting-switch-row" for="setUnlimitedGemini">
                <span class="setting-row-copy">
                  <span class="setting-row-title" data-i18n="unlimitedGeminiLbl">Gemini 周池不限量</span>
                  <span class="setting-row-desc" data-i18n="unlimitedPoolDesc">照常统计用量，但不判超额、不提醒、不自动锁（独立费用上限仍生效）</span>
                </span>
                <span class="agf-switch">
                  <input type="checkbox" role="switch" id="setUnlimitedGemini" class="agf-switch-input" />
                  <span class="agf-switch-track" aria-hidden="true"><span class="agf-switch-thumb"></span></span>
                </span>
              </label>

              <label class="setting-row setting-switch-row" for="setUnlimitedClaude">
                <span class="setting-row-copy">
                  <span class="setting-row-title" data-i18n="unlimitedClaudeLbl">Claude / 第三方周池不限量</span>
                  <span class="setting-row-desc" data-i18n="unlimitedPoolDesc">照常统计用量，但不判超额、不提醒、不自动锁（独立费用上限仍生效）</span>
                </span>
                <span class="agf-switch">
                  <input type="checkbox" role="switch" id="setUnlimitedClaude" class="agf-switch-input" />
                  <span class="agf-switch-track" aria-hidden="true"><span class="agf-switch-thumb"></span></span>
                </span>
              </label>
            </div>
          </section>

          <section class="settings-section">
            <div class="settings-section-head" data-i18n="secPricing">参考定价</div>
            <div class="settings-group settings-group-list">
              <div class="setting-row setting-row-pricing">
                <div class="setting-row-copy">
                  <div class="setting-row-title" data-i18n="pricingTierLbl">模型参考单价与额度倍率（自定义 / models.dev / 内置）</div>
                  <div id="pricingCacheStatus" class="setting-row-desc mono">—</div>
                </div>
                <div class="setting-row-actions">
                  <button type="button" class="btn btn-sm" id="togglePricingEditorBtn">查看 / 自定义单价与倍率</button>
                  <button type="button" class="btn btn-sm" id="syncPricingBtn" data-i18n="syncPricingBtn">同步最新定价</button>
                </div>
              </div>

              <div id="pricingEditorBox" class="pricing-editor pricing-editor-embedded">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
                  <input id="pricingSearchInput" placeholder="搜索模型（如 gemini-4 / opus / flash）" style="flex:1;min-width:160px;height:30px;padding:0 9px;font-size:12px;border-radius:6px;border:1px solid var(--hairline-strong);background:var(--surface-card);color:var(--ink)" />
                  <span id="pricingUnitCaption" class="mono" style="font-size:11px;color:var(--muted)">$/1M In / Out / Cache · 额度倍率 ×</span>
                </div>
                <div id="pricingEditorList" class="pricing-list"></div>
              </div>
            </div>
          </section>

          <details class="adv-details" id="advancedRulesDetails">
            <summary id="advancedRulesSummary">高级设置（时区 / 预警 / 离线 / 最低版本门禁 / 一键部署 Hook / 查看密码）</summary>
            <div class="adv-details-body">
              <div class="row-2">
                <div class="field"><label data-i18n="warnPct">份额预警比例 (%)</label><input id="setWarnPct" class="mono" type="number" min="10" max="100" /></div>
                <div class="field"><label data-i18n="offlineHrs">离线判定 (h)</label><input id="setOfflineHrs" class="mono" type="number" min="1" max="720" /></div>
              </div>
              <div class="row-2">
                <div class="field">
                  <label data-i18n="tzLbl">统计时区</label>
                  <select id="setTimezone">
                    <option value="480">UTC+8 (北京 / 新加坡 / 香港)</option>
                    <option value="540">UTC+9 (东京 / 首尔)</option>
                    <option value="0">UTC+0 (伦敦 / UTC)</option>
                    <option value="-300">UTC-5 (美东 EST)</option>
                    <option value="-480">UTC-8 (美西 PST)</option>
                    <option value="60">UTC+1 (中欧 CET)</option>
                  </select>
                </div>
                <div class="field">
                  <label data-i18n="viewKeyLbl">家庭组查看密码（留空公开）</label>
                  <input id="setViewKey" class="mono" placeholder="留空不加密" />
                </div>
              </div>
              <div class="field" style="margin-bottom:0">
                <label data-i18n="minClientVerLbl">最低客户端版本门禁（可选择版本、输入筛选，或跟随最新）</label>
                <div class="ver-combo" id="minClientVerCombo">
                  <input id="setMinClientVer" class="mono ver-combo-input" type="text" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="minClientVerMenu" autocomplete="off" spellcheck="false" placeholder="选择版本 / 输入筛选 / latest（留空不限制）" />
                  <div class="ver-combo-actions">
                    <button type="button" class="ver-combo-btn ver-combo-clear" id="clearMinClientVerBtn" title="清空（不限制）" aria-label="清空" style="display:none">
                      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
                    </button>
                    <button type="button" class="ver-combo-btn ver-combo-toggle" id="toggleMinClientVerBtn" title="展开版本列表" aria-label="展开版本列表" aria-expanded="false">
                      <svg class="cselect-chev" width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4.2 6.2L8 10L11.8 6.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
                    </button>
                  </div>
                </div>
                <div class="ver-combo-hint" id="minClientVerHint"></div>
              </div>
              <div class="field" style="margin-top:10px;margin-bottom:0">
                <label id="deployHookUrlLbl">一键云端部署 Hook URL（选填 · 仅 HTTPS）</label>
                <input id="setDeployHookUrl" class="mono" type="url" autocomplete="off" spellcheck="false" placeholder="https://api.cloudflare.com/client/v4/.../deploy_hooks/..." />
                <div class="setting-row-desc" id="deployHookHint" style="margin-top:4px">支持 Cloudflare Workers Builds Deploy Hook、Docker Watchtower / Coolify / Portainer 等 Webhook；配置后点击左上角版本号即可一键触发更新部署。</div>
              </div>
              <div class="field" style="margin-top:8px;margin-bottom:0">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px">
                  <label id="deployHookTokenLbl" style="margin:0">Deploy Hook Bearer Token（选填 · 仅服务端保存）</label>
                  <button type="button" class="quota-fill-btn" id="clearDeployHookTokenBtn" style="display:none">清除已存 Token</button>
                </div>
                <input id="setDeployHookToken" class="mono" type="password" autocomplete="new-password" placeholder="留空不传或保持已存 Token" />
              </div>
            </div>
          </details>

          <div class="rules-save-bar">
            <button class="btn btn-primary" id="saveSettingsBtn" data-i18n="save">保存配置</button>
            <span id="settingsMsg" class="msg-line" style="margin:0;color:var(--good)"></span>
          </div>
        </div>

        <!-- Tab 4: Notification Settings -->
        <div class="tab-pane" id="pane-notify">
          <div style="font-size:12px;color:var(--body);background:var(--canvas-soft);border:1px solid var(--hairline);border-radius:var(--r-md);padding:9px 12px;margin-bottom:12px;line-height:1.5" id="notifyIntro" data-i18n="notifyIntro">
            配置飞书、钉钉、企业微信、Telegram、Discord 或自定义 HTTPS Webhook，在成员配额预警/超额、主号周额度偏低、成员离线或触发防篡改告警时自动推送群通知。
          </div>
          <div class="sec-h" style="margin-top:0" data-i18n="notifySubhead">群通知（Webhook）</div>
          <div class="row-2">
            <div class="field">
              <label data-i18n="webhookTypeLbl">平台</label>
              <select id="setWebhookType">
                <option value="auto">自动识别</option>
                <option value="feishu">飞书 / Lark</option>
                <option value="dingtalk">钉钉</option>
                <option value="wecom">企业微信</option>
                <option value="telegram">Telegram</option>
                <option value="discord">Discord</option>
                <option value="generic">Generic JSON</option>
              </select>
            </div>
            <div class="field"><label>HTTPS Webhook URL</label><input id="setWebhookUrl" class="mono" placeholder="https://..." /></div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px;margin-bottom:14px;align-items:center">
            <button type="button" class="btn btn-primary" id="saveNotifyBtn" data-i18n="saveNotify">保存通知设置</button>
            <button type="button" class="btn" id="testWebhookBtn" data-i18n="testWebhook">发送测试通知</button>
            <span id="notifyMsg" class="msg-line" style="margin:0;color:var(--good)"></span>
          </div>

          <div class="sec-h" data-i18n="alertsTitle">近期通知记录</div>
          <div id="adminAlertsList" class="log-list"></div>
        </div>

        <!-- Tab 5: Access, Privacy & Clean Mode -->
        <div class="tab-pane" id="pane-privacy">
          <section class="settings-section">
            <div class="settings-section-head" data-i18n="secAccessPrivacy">访问与隐私</div>
            <div class="settings-group settings-group-list">
              <div class="setting-row setting-row-access">
                <div class="setting-row-copy">
                  <div class="setting-row-title" data-i18n="accessModeLbl">看板访问权限</div>
                  <div class="setting-row-desc" id="accessModeHint">推荐 · 零密码，成员通过 agy-family open 免密进入</div>
                </div>
                <input type="hidden" id="setAccessMode" value="cli-only" />
                <div class="seg-pick" id="accessModeSeg" role="radiogroup" aria-label="看板访问权限">
                  <button type="button" class="seg-pick-btn" role="radio" aria-checked="true" data-access="cli-only" data-i18n="accessCliOnlyShort">仅限成员登录</button>
                  <button type="button" class="seg-pick-btn" role="radio" aria-checked="false" data-access="public" data-i18n="accessPublicShort">公开只读</button>
                </div>
              </div>

              <label class="setting-row setting-switch-row" for="setMaskEmail">
                <span class="setting-row-copy">
                  <span class="setting-row-title" data-i18n="maskEmailLbl">页面邮箱脱敏</span>
                  <span class="setting-row-desc" id="maskEmailDesc">已开启 · 看板显示为 <code class="inline-preview mono">xy***@gmail.com</code></span>
                </span>
                <span class="agf-switch">
                  <input type="checkbox" role="switch" id="setMaskEmail" class="agf-switch-input" checked />
                  <span class="agf-switch-track" aria-hidden="true"><span class="agf-switch-thumb"></span></span>
                </span>
              </label>

              <label class="setting-row setting-switch-row" for="setMaskIp">
                <span class="setting-row-copy">
                  <span class="setting-row-title" data-i18n="maskIpLbl">页面 IP 脱敏</span>
                  <span class="setting-row-desc" id="maskIpDesc">已开启 · 看板显示为 <code class="inline-preview mono">104.233.*.*</code></span>
                </span>
                <span class="agf-switch">
                  <input type="checkbox" role="switch" id="setMaskIp" class="agf-switch-input" checked />
                  <span class="agf-switch-track" aria-hidden="true"><span class="agf-switch-thumb"></span></span>
                </span>
              </label>
            </div>
          </section>

          <section class="settings-section">
            <div class="settings-section-head" data-i18n="secCleanMode">清爽模式显示模块</div>
            <div class="settings-inline-hint" style="margin:0 0 8px" data-i18n="cleanModeHint">清爽模式下自动隐藏全部小字说明。可在下方配置哪些首页模块在清爽模式下保持显示，成员可通过右下角按钮随时在清爽与完整模式间切换。</div>
            <div class="settings-group settings-group-list" id="cleanModeSwitchList">
              <label class="setting-row setting-switch-row" for="setCmKpiMaster">
                <span class="setting-row-copy">
                  <span class="setting-row-title" data-i18n="cmKpiMaster">主号订阅额度卡片</span>
                </span>
                <span class="agf-switch">
                  <input type="checkbox" role="switch" id="setCmKpiMaster" class="agf-switch-input" data-cm-key="kpiMaster" checked />
                  <span class="agf-switch-track" aria-hidden="true"><span class="agf-switch-thumb"></span></span>
                </span>
              </label>
              <label class="setting-row setting-switch-row" for="setCmKpiTotal">
                <span class="setting-row-copy">
                  <span class="setting-row-title" data-i18n="cmKpiTotal">家庭组总用量卡片</span>
                </span>
                <span class="agf-switch">
                  <input type="checkbox" role="switch" id="setCmKpiTotal" class="agf-switch-input" data-cm-key="kpiTotal" />
                  <span class="agf-switch-track" aria-hidden="true"><span class="agf-switch-thumb"></span></span>
                </span>
              </label>
              <label class="setting-row setting-switch-row" for="setCmKpiQuota">
                <span class="setting-row-copy">
                  <span class="setting-row-title" data-i18n="cmKpiQuota">配额状态卡片</span>
                </span>
                <span class="agf-switch">
                  <input type="checkbox" role="switch" id="setCmKpiQuota" class="agf-switch-input" data-cm-key="kpiQuota" />
                  <span class="agf-switch-track" aria-hidden="true"><span class="agf-switch-thumb"></span></span>
                </span>
              </label>
              <label class="setting-row setting-switch-row" for="setCmKpiCache">
                <span class="setting-row-copy">
                  <span class="setting-row-title" data-i18n="cmKpiCache">缓存命中与端侧卡片</span>
                </span>
                <span class="agf-switch">
                  <input type="checkbox" role="switch" id="setCmKpiCache" class="agf-switch-input" data-cm-key="kpiCache" />
                  <span class="agf-switch-track" aria-hidden="true"><span class="agf-switch-thumb"></span></span>
                </span>
              </label>
              <label class="setting-row setting-switch-row" for="setCmRibbon">
                <span class="setting-row-copy">
                  <span class="setting-row-title" data-i18n="cmRibbon">成员占比条</span>
                </span>
                <span class="agf-switch">
                  <input type="checkbox" role="switch" id="setCmRibbon" class="agf-switch-input" data-cm-key="ribbon" checked />
                  <span class="agf-switch-track" aria-hidden="true"><span class="agf-switch-thumb"></span></span>
                </span>
              </label>
              <label class="setting-row setting-switch-row" for="setCmChart">
                <span class="setting-row-copy">
                  <span class="setting-row-title" data-i18n="cmChart">24 小时 / 按日走势图</span>
                </span>
                <span class="agf-switch">
                  <input type="checkbox" role="switch" id="setCmChart" class="agf-switch-input" data-cm-key="chart" />
                  <span class="agf-switch-track" aria-hidden="true"><span class="agf-switch-thumb"></span></span>
                </span>
              </label>
              <label class="setting-row setting-switch-row" for="setCmModels">
                <span class="setting-row-copy">
                  <span class="setting-row-title" data-i18n="cmModels">模型使用占比</span>
                </span>
                <span class="agf-switch">
                  <input type="checkbox" role="switch" id="setCmModels" class="agf-switch-input" data-cm-key="models" />
                  <span class="agf-switch-track" aria-hidden="true"><span class="agf-switch-thumb"></span></span>
                </span>
              </label>
              <label class="setting-row setting-switch-row" for="setCmBanners">
                <span class="setting-row-copy">
                  <span class="setting-row-title" data-i18n="cmBanners">顶部待核对横幅</span>
                </span>
                <span class="agf-switch">
                  <input type="checkbox" role="switch" id="setCmBanners" class="agf-switch-input" data-cm-key="banners" />
                  <span class="agf-switch-track" aria-hidden="true"><span class="agf-switch-thumb"></span></span>
                </span>
              </label>
              <label class="setting-row setting-switch-row" for="setCmFooter">
                <span class="setting-row-copy">
                  <span class="setting-row-title" data-i18n="cmFooter">底部页脚</span>
                </span>
                <span class="agf-switch">
                  <input type="checkbox" role="switch" id="setCmFooter" class="agf-switch-input" data-cm-key="footer" />
                  <span class="agf-switch-track" aria-hidden="true"><span class="agf-switch-thumb"></span></span>
                </span>
              </label>
            </div>
          </section>

          <div class="rules-save-bar">
            <button class="btn btn-primary" id="savePrivacyBtn" data-i18n="savePrivacy">保存隐私与显示配置</button>
            <span id="privacyMsg" class="msg-line" style="margin:0;color:var(--good)"></span>
          </div>
        </div>

        <!-- Tab 6: Integrity Audit -->
        <div class="tab-pane" id="pane-audit">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px;flex-wrap:wrap">
            <div class="sec-h" data-i18n="integrityTitle" style="margin:0">防篡改审计与离线巡检</div>
            <div style="display:flex;gap:6px">
              <button class="btn btn-sm" id="checkOfflineBtn" data-i18n="checkOffline">立即检查离线</button>
              <button class="btn btn-sm btn-danger" id="clearIntegrityBtn" data-i18n="clearIntegrity">清空记录</button>
            </div>
          </div>
          <div id="offlineCheckMsg" class="msg-line" style="margin-top:0;margin-bottom:8px;color:var(--primary)"></div>
          <div id="adminAuditDiag"></div>
          <div id="adminIntegrityList" class="log-list"></div>
        </div>
      </div>
    </div>
  </div>
</div>

<div class="cselect-menu" id="agfSelectMenu" role="listbox" aria-hidden="true"></div>
<div class="cselect-menu ver-combo-menu" id="minClientVerMenu" role="listbox" aria-hidden="true"></div>

<div class="confirm-overlay" id="confirmOverlay" role="dialog" aria-modal="true" aria-labelledby="confirmTitle">
  <div class="confirm-card">
    <div class="confirm-head">
      <div class="confirm-ico" aria-hidden="true">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
          <path d="M8 2.2L14.2 13.2H1.8L8 2.2Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>
          <path d="M8 6.4V9.5M8 11.4V11.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
        </svg>
      </div>
      <div>
        <div class="confirm-title" id="confirmTitle">确认操作</div>
        <div class="confirm-msg" id="confirmMsg"></div>
        <label class="confirm-opt" id="confirmOptWrap" style="display:none">
          <input type="checkbox" id="confirmOptCheck" />
          <span id="confirmOptLabel"></span>
        </label>
      </div>
    </div>
    <div class="confirm-actions">
      <button type="button" class="btn btn-sm" id="confirmCancelBtn">取消</button>
      <button type="button" class="btn btn-sm btn-danger" id="confirmOkBtn">确认</button>
    </div>
  </div>
</div>

<div class="qtip-card" id="agfTipCard" role="tooltip" aria-hidden="true"></div>

<div class="toast" id="toast" role="status" aria-live="polite"><span class="toast-dot"></span><span id="toastText"></span></div>
`;
}
