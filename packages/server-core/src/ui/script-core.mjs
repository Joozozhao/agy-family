// Client i18n dictionary, reactive state, formatters, guide modal, skeleton, and fetchBoard.

import { SERVER_VERSION } from '../http-utils.mjs';
import { renderVersionReports } from './version-recovery.mjs';
import { safeVersion } from '../../../core/src/version-recovery.mjs';
import { formatPendingWindow } from '../../../core/src/quota-display.mjs';
import {
  computeInverseQuotaAllocation,
  computeMonthlyPoolShares,
} from '../weekly-snapshots.mjs';

export function renderScriptCore({ serverVersion = SERVER_VERSION } = {}) {
  return `const __name = (target) => target;
const DEFAULT_SERVER_VERSION = ${JSON.stringify(String(serverVersion || SERVER_VERSION).replace(/^v/i, '').trim())};
const safeVersion = ${safeVersion.toString()};
const renderVersionReports = ${renderVersionReports.toString()};
document.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-recovery-copy]');
  if (!button) return;
  try {
    await copyText(button.dataset.recoveryCopy);
    showToast(lang === 'zh' ? '已复制' : 'Copied');
  } catch {
    showToast(lang === 'zh' ? '复制失败' : 'Copy failed', 'err');
  }
});
const formatPendingWindow = ${formatPendingWindow.toString()};
const computeInverseQuotaAllocation = ${computeInverseQuotaAllocation.toString()};
const computeMonthlyPoolShares = ${computeMonthlyPoolShares.toString()};
const I18N = {
  zh: {
    today: '今日', week: '近 7 天', cycle: '本周期', days30: '30 天',
    srcAll: '全部', srcIde: '桌面 IDE', chart24h: '24 小时', chartDaily: '按日走势',
    guideBtn: '加入指南', admin: '家庭组管理', exportCsv: '导出 CSV', lock: '锁定退出',
    heroSpend: '家庭组总用量', kpiQuota: '配额状态', kpiCache: '缓存命中与端侧', kpiMaster: '主号订阅额度', bindMasterLink: '立即同步',
    membersPanelTitle: '成员配额与已上报用量',
    colMember: '家庭成员', colCap: '分配份额与进度', colUsd: '已上报用量占比', colTokens: 'Tokens / 轮次', colMix: '主要模型与端',
    reportedShareHelp: '按当前筛选范围内已上报用量的参考费用计算。',
    hourlyTitle: '最近 24 小时用量占比节律',
    modelTitle: '模型使用占比', modelSub: '三级缓存定价 · 金额仅作参考',
    pricingTierLbl: '模型参考单价与额度倍率（自定义 / models.dev / 内置）',
    syncPricingBtn: '同步最新定价',
    privacyNote: '客户端在本机识别账号。看板接收用量、额度及设备与账号校验信息，不接收对话、代码、文件路径或 Google 凭据。',
    ok: '份额内', warn: '略超份额', over: '超出份额', online: '在线', idle: '闲置', offline: '离线', never: '尚未同步',
    adminPanel: '家庭组管理', unlockHead: '解锁家庭组管理控制台',
    adminKeyLbl: '输入部署时生成的管理员密钥 (AGY_FAMILY_ADMIN_KEY)', unlock: '解锁控制台',
    tabMembers: '家庭成员', tabMaster: '主号订阅', tabSnapshots: '历史用量快照', tabRules: '配额与规则', tabNotify: '通知设置', tabPrivacy: '访问与隐私', tabAudit: '防篡改审计',
    snapshotsHead: '每周池用量快照',
    tabBilling: '月费结算', billingEnable: '启用本期预计应摊',
    billingHint: '所有可查看看板的人都能看到预计金额。按全部来源的模型参考价分摊，不影响配额或自动锁。',
    billingFeeLbl: '固定月费', billingCurrencyLbl: '币种', billingDayLbl: '每月起始日',
    billingDayHint: '按看板时区的零点切换，短月取月末。起始日也用于月度额度上限。待确认账单采用当前月费和参考价。',
    billingSave: '保存月费设置', billingHistory: '历史账单', billingSelect: '已结束的账期', billingRefresh: '刷新',
    billingConfirm: '确认并冻结账单', billingExport: '导出已确认账单 CSV',
    snapshotsIntro: '系统在每次周额度重置前自动封存 Gemini 与 Claude 各池成员消耗比例；可回看每周明细，或任选一周一键反向生成配额。',
    addMember: '添加家庭成员', name: '成员姓名 / 昵称', roleLbl: '家庭组角色', roleMember: '家庭成员', roleManager: '主号（家庭组管理员）',
    roleManagerShort: '主号', color: '标识色',
    quotaPctLbl: '配额比例 (%)',
    quotaPctGeminiLbl: 'Gemini 池份额 (%)', quotaPct3pLbl: 'Claude / 第三方池份额 (%)',
    poolQuotaPh: '留空沿用总份额 · 0 = 不分配该池', poolQuotaNote: '仅订阅模式（Gemini / Claude 周池分开核算）生效，每个池单独合计 100%。',
    emailLbl: '家庭组 Google 邮箱（选填 · 默认在看板展示，可在规则中开启脱敏遮挡；切其他号自动免计）',
    acctVerified: '✓ 家庭组号', acctMismatch: '非家庭组号 · 免计', acctPending: '待核验',
    genInvite: '创建成员并生成邀请码', memberList: '已添加成员',
    masterQuotaHead: '订阅额度与采集时间', clearMasterQuota: '清除记录',
    masterQuickSyncHead: '刷新订阅额度', requestQuotaRefresh: '请求主号刷新', copyCmd: '复制',
    rulesNoteShort: 'Google 家庭组最多 6 人 · 总额 100% · 支持 0% 仅网页端成员',
    rulesNoteMore: '规则说明',
    rulesNote: '遵循 Google 家庭组规则（最多 6 人：1 位主号 + 最多 5 位家庭成员）。成员总额 100%：支持手动指定单人比例，未指定成员自动继承剩余份额；可将仅享受网页端（如 Gemini Web / Google One）、不含 Antigravity 额度的成员设为 0%，不占共享池份额且不阻断校准，一旦误用 Antigravity 将立即标红超额。限额随主号周额度重置自动归零，历史用量永久保留。',
    secGeneralSync: '基础与同步',
    secAccessPrivacy: '访问与隐私',
    secCleanMode: '清爽模式显示模块',
    cleanModeHint: '清爽模式下自动隐藏全部小字说明。可在下方配置哪些首页模块在清爽模式下保持显示，成员可通过右下角按钮随时在清爽与完整模式间切换。',
    cmKpiMaster: '主号订阅额度卡片',
    cmKpiTotal: '家庭组总用量卡片',
    cmKpiQuota: '配额状态卡片',
    cmKpiCache: '缓存命中与端侧卡片',
    cmRibbon: '成员占比条',
    cmChart: '24 小时 / 按日走势图',
    cmModels: '模型使用占比',
    cmBanners: '顶部待核对横幅',
    cmFooter: '底部页脚',
    savePrivacy: '保存隐私与显示配置',
    secPricing: '参考定价',
    secUnit: '秒',
    boardNameLbl: '家庭组看板名称', accessModeLbl: '看板访问权限',
    accessCliOnlyShort: '仅限成员登录',
    accessPublicShort: '公开只读',
    overQuotaActionLbl: '超额客户端管控策略（IDE / App / CLI 生效）',
    policyNotifyTitle: '仅提醒通知',
    policyNotifyDesc: '超额发提醒，不自动拦截',
    policyAutoLockTitle: '超额自动锁',
    policyAutoLockDesc: '客户端自动拦截，重置自动恢复',
    policyManualLockTitle: '仅手动锁定',
    policyManualLockDesc: '仅拦截管理员手动锁定的成员',
    recommendedTag: '推荐',
    autoLockFullSyncLbl: '用量同步核实后再自动锁定',
    autoLockFullSyncDesc: '仅限订阅模式。开启后，暂估超额只提醒，Gemini 和 Claude 分别核实。设备长期离线会推迟该池的自动锁定，不影响手动锁定和独立费用上限。',
    overQuotaActionHint: '仅限家庭组绑定账号，管理员默认豁免。双池订阅中，单池超额只暂停该池。默认情况下，暂估超额且已上报用量较大时也会自动锁定，补传后若未超额则自动解除。锁定期间收到用量上报会提示核实，可能包含锁前补报或在途任务。',
    maskEmailLbl: '页面邮箱脱敏', maskIpLbl: '页面 IP 脱敏',
    unlimitedPoolsLbl: '不限量周池（仅订阅模式）', unlimitedGeminiLbl: 'Gemini 周池不限量', unlimitedClaudeLbl: 'Claude / 第三方周池不限量',
    unlimitedPoolDesc: '照常统计用量，但不判超额、不提醒、不自动锁（独立费用上限仍生效）', unlimitedTag: '不限量',
    warnPct: '份额预警比例 (%)', offlineHrs: '离线判定 (h)',
    syncIntervalLbl: '组员同步间隔',
    syncIntervalHintLbl: '同步说明',
    syncIntervalHint: 'Stop hook 在每轮对话结束时触发，sync --watch 仅在运行时定期同步。间隔默认 180 秒，最低 15 秒。设备在线无法证明后台同步或请求前检查正在运行。',
    tzLbl: '统计时区',
    viewKeyLbl: '家庭组查看密码（留空则公开，新邀请码自动携带）',
    minClientVerLbl: '最低客户端版本门禁（可选择版本、输入筛选，或跟随最新）',
    notifySubhead: '群通知（Webhook）', webhookTypeLbl: '平台',
    notifyIntro: '配置飞书、钉钉、企业微信、Telegram、Discord 或自定义 HTTPS Webhook，在成员配额预警/超额、主号周额度偏低、成员离线或触发防篡改告警时自动推送群通知。',
    saveNotify: '保存通知设置',
    integrityTitle: '防篡改审计与离线巡检', checkOffline: '立即检查离线', clearIntegrity: '清空记录',
    alertsTitle: '近期通知记录',
    save: '保存配置', testWebhook: '发送测试通知', edit: '编辑', pause: '停用', resume: '恢复',
    lockMember: '锁定', unlockMember: '解锁', lockedTag: '已手动锁', autoLockedTag: '已自动锁', exemptTag: '已豁免',
    lockModeLbl: '客户端锁定状态', lockReasonLbl: '锁定原因（选填，将展示给成员）',
    usageSinceLbl: '用量起计时间（按小时统计，留空则不限制）',
    purgeBeforeSinceLbl: '同时清理起计小时之前已入库的历史用量',
    newMemberUsageSinceNowLbl: '从当前小时起计，可能包含本小时内早于入组的用量',
    rotate: '重置码', addDeviceInvite: '新增设备码', del: '移除', saveMember: '保存', cancel: '取消',
    cycleFloorSummary: '官方中途重置兜底：手动标记本轮周池起算时间（不删历史用量）',
    cycleFloorHint: '若 Google 在周周期中途临时回满额度但保留旧重置时间，系统会自动识别显著回弹；如遇未捕获的官方重置，可在此指定本轮周池分摊的起算时间，不删除任何历史记录。',
    cycleFloorPoolLbl: '目标周池', cycleFloorAtLbl: '起算时间（看板时区）',
    cycleFloorOptGemini: 'Gemini 周池', cycleFloorOptClaude: 'Claude 周池', cycleFloorOptAll: 'Gemini + Claude 双池',
    saveCycleFloorBtn: '设为本轮起点', setCycleFloorNowBtn: '从现在起算', clearCycleFloorBtn: '恢复默认周期',
    copyInvite: '复制邀请码', copied: '已复制', pausedTag: '已停用',
    guideTitle: '30 秒加入家庭组',
  },
  en: {
    today: 'Today', week: '7 days', cycle: 'Cycle', days30: '30 days',
    srcAll: 'All', srcIde: 'IDE', chart24h: '24h', chartDaily: 'Daily',
    guideBtn: 'How to join', admin: 'Manage family', exportCsv: 'Export CSV', lock: 'Lock',
    heroSpend: 'Family group usage', kpiQuota: 'Quota status', kpiCache: 'Cache & clients', kpiMaster: 'Master subscription', bindMasterLink: 'Sync now',
    membersPanelTitle: 'Member quotas & reported usage',
    colMember: 'Family member', colCap: 'Quota & progress', colUsd: 'Share of reported usage', colTokens: 'Tokens / steps', colMix: 'Primary model & client',
    reportedShareHelp: 'Calculated from the reference cost of usage reported in this view.',
    hourlyTitle: '24-hour usage share rhythm',
    modelTitle: 'Model usage share', modelSub: '3-tier pricing · USD as ref',
    pricingTierLbl: 'Model reference pricing & quota multipliers',
    syncPricingBtn: 'Sync live pricing',
    privacyNote: 'The board receives usage, quota, device and account verification data. Chats, code, file paths and Google credentials stay off the board.',
    ok: 'Balanced', warn: 'Above share', over: 'Over share', online: 'Online', idle: 'Idle', offline: 'Offline', never: 'No sync yet',
    adminPanel: 'Family manager', unlockHead: 'Unlock Family Group Console',
    adminKeyLbl: 'Enter your manager secret (AGY_FAMILY_ADMIN_KEY)', unlock: 'Unlock console',
    tabMembers: 'Members', tabMaster: 'Master quota', tabSnapshots: 'Usage snapshots', tabRules: 'Quotas & rules', tabNotify: 'Notifications', tabPrivacy: 'Access & privacy', tabAudit: 'Integrity audit',
    snapshotsHead: 'Weekly pool usage snapshots',
    tabBilling: 'Monthly billing', billingEnable: 'Show current monthly estimates',
    billingHint: 'Everyone with board access can see the amounts. Estimates use model reference prices across all sources. Quotas and locks are unaffected.',
    billingFeeLbl: 'Monthly fee', billingCurrencyLbl: 'Currency', billingDayLbl: 'Start day',
    billingDayHint: 'Starts at midnight in the board time zone, using the last day of shorter months. Monthly spending caps use this day too. Pending periods use the current fee and reference prices.',
    billingSave: 'Save billing settings', billingHistory: 'Statements', billingSelect: 'Closed period', billingRefresh: 'Refresh',
    billingConfirm: 'Confirm and freeze', billingExport: 'Export confirmed CSV',
    snapshotsIntro: 'Automatically snapshots per-member Gemini & Claude pool shares before each weekly reset. Review past cycles or rebalance quotas from any week in one click.',
    addMember: 'Add family member', name: 'Name', roleLbl: 'Role', roleMember: 'Family member', roleManager: 'Master (Family Manager)',
    roleManagerShort: 'Master', color: 'Color',
    quotaPctLbl: 'Quota share (%)',
    quotaPctGeminiLbl: 'Gemini pool share (%)', quotaPct3pLbl: 'Claude / 3rd-party pool share (%)',
    poolQuotaPh: 'Blank = inherit overall share · 0 = disable pool', poolQuotaNote: 'Subscription mode only (Gemini / Claude weekly pools); each pool sums to 100% on its own.',
    emailLbl: 'Family Google email (optional · shown on board unless masking is enabled; skips non-family accounts)',
    acctVerified: '✓ Family acct', acctMismatch: 'Other acct · paused', acctPending: 'Acct pending',
    genInvite: 'Add member & generate invite', memberList: 'Current members',
    masterQuotaHead: 'Subscription quota and last readings', clearMasterQuota: 'Clear',
    masterQuickSyncHead: 'Refresh quota', requestQuotaRefresh: 'Request refresh', copyCmd: 'Copy',
    rulesNoteShort: 'Up to 6 members · 100% total share · 0% supported for web-only members',
    rulesNoteMore: 'Details',
    rulesNote: 'Follows Google Family Group rules (up to 6: 1 master + 5 members). Total share is 100%: pin custom % per member and unassigned members auto-inherit the remainder; set 0% for web-only members (e.g. Gemini Web / Google One) who do not share Antigravity quota — excluded from pool split and offline/coverage noise, while any Antigravity usage immediately flags over-quota. Limits auto-reset with the master weekly quota while usage history stays recorded.',
    secGeneralSync: 'General & sync',
    secAccessPrivacy: 'Access & privacy',
    secCleanMode: 'Clean mode modules',
    cleanModeHint: 'All small helper descriptions are hidden in Clean mode. Toggle which homepage modules stay visible below; members can switch between Clean and Full mode from the bottom-right dock.',
    cmKpiMaster: 'Master subscription card',
    cmKpiTotal: 'Family usage total card',
    cmKpiQuota: 'Quota status card',
    cmKpiCache: 'Cache & clients card',
    cmRibbon: 'Member share ribbon',
    cmChart: '24h / daily activity chart',
    cmModels: 'Model usage breakdown',
    cmBanners: 'Pending sync banner',
    cmFooter: 'Footer bar',
    savePrivacy: 'Save privacy & display',
    secPricing: 'Reference pricing',
    secUnit: 'sec',
    boardNameLbl: 'Board title', accessModeLbl: 'Board access',
    accessCliOnlyShort: 'Members only',
    accessPublicShort: 'Public read-only',
    overQuotaActionLbl: 'Over-quota client enforcement (IDE / App / CLI)',
    policyNotifyTitle: 'Notify only',
    policyNotifyDesc: 'Alert on over-quota without blocking',
    policyAutoLockTitle: 'Auto-lock',
    policyAutoLockDesc: 'Block client until quota resets',
    policyManualLockTitle: 'Manual lock only',
    policyManualLockDesc: 'Block only manually locked members',
    recommendedTag: 'Recommended',
    autoLockFullSyncLbl: 'Wait for usage sync before auto-locking',
    autoLockFullSyncDesc: 'Subscriptions only. Provisional overages trigger alerts only. Gemini and Claude are verified separately. Offline devices can delay a pool lock, but not manual locks or individual spending caps.',
    overQuotaActionHint: 'Applies only to bound family accounts. Managers are exempt from auto-lock. Each subscription pool is enforced separately. By default, substantial reported usage can trigger a provisional lock that clears if later syncs bring usage under the limit. Usage reported during a lock may include late reports or work already in progress.',
    maskEmailLbl: 'Mask emails on board', maskIpLbl: 'Mask IP addresses on board',
    unlimitedPoolsLbl: 'Unlimited weekly pools (subscription mode)', unlimitedGeminiLbl: 'Gemini weekly pool unlimited', unlimitedClaudeLbl: 'Claude / 3rd-party weekly pool unlimited',
    unlimitedPoolDesc: 'Usage is still tracked, but never flagged over, alerted or auto-locked (explicit USD caps still apply)', unlimitedTag: 'Unlimited',
    warnPct: 'Share warn %', offlineHrs: 'Offline hours',
    syncIntervalLbl: 'Sync interval',
    syncIntervalHintLbl: 'Sync interval',
    syncIntervalHint: 'The Stop hook runs after each turn. Periodic sync requires a running sync --watch process. The interval defaults to 180s (min 15s). Online status alone cannot confirm background sync or pre-request checks.',
    tzLbl: 'Timezone',
    viewKeyLbl: 'Family group view key (optional; auto-carried in new invites)',
    minClientVerLbl: 'Minimum client version gate (pick version, type to filter, or follow latest)',
    notifySubhead: 'Group notifications (Webhook)', webhookTypeLbl: 'Platform',
    notifyIntro: 'Configure Feishu, DingTalk, WeCom, Telegram, Discord, or a custom HTTPS webhook to receive quota warnings, low master quota alerts, offline reminders, and integrity events.',
    saveNotify: 'Save notification settings',
    integrityTitle: 'Integrity audit & offline check', checkOffline: 'Check offline now', clearIntegrity: 'Clear log',
    alertsTitle: 'Recent alerts',
    save: 'Save changes', testWebhook: 'Send test alert', edit: 'Edit', pause: 'Pause', resume: 'Resume',
    lockMember: 'Lock', unlockMember: 'Unlock', lockedTag: 'Manual lock', autoLockedTag: 'Auto-locked', exemptTag: 'Exempt',
    lockModeLbl: 'Client lock status', lockReasonLbl: 'Lock reason (optional, shown to member)',
    usageSinceLbl: 'Count usage from (hourly buckets, blank for no cutoff)',
    purgeBeforeSinceLbl: 'Also purge stored usage before the first included hour',
    newMemberUsageSinceNowLbl: 'Start with the current hour, including any usage earlier this hour before joining',
    rotate: 'Rotate', addDeviceInvite: 'Add device', del: 'Remove', saveMember: 'Save', cancel: 'Cancel',
    cycleFloorSummary: 'Mid-cycle reset fallback: set weekly split start time (keeps history)',
    cycleFloorHint: 'When Google resets a weekly pool mid-cycle while keeping the old reset time, significant rebounds are cut off automatically; use this to mark a custom split start time without deleting usage history.',
    cycleFloorPoolLbl: 'Target weekly pool', cycleFloorAtLbl: 'Split start time (board timezone)',
    cycleFloorOptGemini: 'Gemini weekly pool', cycleFloorOptClaude: 'Claude weekly pool', cycleFloorOptAll: 'Gemini + Claude pools',
    saveCycleFloorBtn: 'Set cycle start', setCycleFloorNowBtn: 'Start from now', clearCycleFloorBtn: 'Restore default',
    copyInvite: 'Copy invite', copied: 'Copied', pausedTag: 'Paused',
    guideTitle: 'Join family group in 30 seconds',
  },
};

let lang = localStorage.getItem('agf_lang') || (navigator.language?.startsWith('zh') ? 'zh' : 'en');
let theme = localStorage.getItem('agf_theme') || 'light';
let cleanMode = localStorage.getItem('agf_clean_mode') === '1';
const DEFAULT_CLEAN_MODE_CFG = {
  kpiMaster: true,
  kpiTotal: false,
  kpiQuota: false,
  kpiCache: false,
  ribbon: true,
  chart: false,
  models: false,
  banners: false,
  footer: false,
};
let cleanModeConfig = { ...DEFAULT_CLEAN_MODE_CFG };
let period = 'today';
let customFrom = '';
let customTo = '';
let boardTzOffsetMin = 480;
let calYear = new Date().getFullYear();
let calMonth = new Date().getMonth();
let draftFrom = '';
let draftTo = '';
let hoverDay = '';
let sourceFilter = 'all';
let sortKey = 'usd';
let sortDir = 'desc';
let chartMode = 'hourly';
let chartModeManual = false;
let lastBoardData = null;
let adminKey = '';
try { sessionStorage.removeItem('agf_admin_key'); } catch {}
let isAdminSession = false;
function hasAdminAuth() {
  return Boolean(adminKey || isAdminSession);
}
let expandedMemberId = null;
let focusedMemberDetail = null;
let pinnedD7ByMember = {};
let latestInviteUri = '';
let adminMembersCache = [];
let adminQuotaHistory = null;
let adminSnapshotPoolFilter = 'all';
let adminSnapshotViewMode = localStorage.getItem('agf_snap_view') === 'monthly' ? 'monthly' : 'weekly';
let adminMonthlyGcMode = localStorage.getItem('agf_monthly_gc_mode') === 'weight_usd' ? 'weight_usd' : 'ratio';
let adminMonthlyGcWeight = (() => {
  const v = Number(localStorage.getItem('agf_monthly_gc_k'));
  return Number.isFinite(v) && v >= 0.1 && v <= 100 ? Math.round(v * 100) / 100 : 6;
})();
let adminMonthlyPlanCost = 0;
let adminMonthlyPlanCurrency = 'USD';
let adminBillingResetDay = 1;
let adminBillingDaySaveTimer = null;
let adminMasterPlanTier = '';
let adminPricingTable = [];
let adminCustomPricing = {};
let adminQuotaMultipliers = {};
let adminServerVersion = '';
let adminClientVersionOptions = [];
let boardServerVersion = '';
let releaseCheckInfo = null;
let releaseCheckDone = false;
let upgradePollTimer = null;
let upgradePollState = null;
let pendingClearDeployHookToken = false;
let editingPriceId = '';
function compareSemver(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da < db ? -1 : 1;
  }
  return 0;
}
function renderClientVersionTag(kind, version, serverVer, opts) {
  const ver = String(version || '').trim();
  const kindLabel = kind === 'extension'
    ? (lang === 'zh' ? '插件' : 'IDE')
    : kind === 'cli'
      ? 'CLI'
      : '';
  if (!ver) {
    if (opts && opts.showUnknown) {
      return '<span class="ntag ntag-ver mono" style="opacity:.72" title="' + esc(lang === 'zh' ? '旧版本客户端尚未上报版本号，建议升级' : 'Version not reported by older client') + '">' + esc((kindLabel ? kindLabel + ' ' : '') + (lang === 'zh' ? '旧版' : 'old')) + '</span>';
    }
    return '';
  }
  const refVer = serverVer || boardServerVersion || adminServerVersion || '';
  const isOutdated = Boolean(refVer && compareSemver(ver, refVer) < 0);
  const txt = (kindLabel ? kindLabel + ' ' : '') + 'v' + ver + (isOutdated ? (lang === 'zh' ? ' 旧版' : ' old') : '');
  const tip = isOutdated
    ? (lang === 'zh'
        ? '当前 ' + (kindLabel || '客户端') + ' v' + ver + '，服务端已是 v' + refVer + '（可执行 agy-family update 一键更新）'
        : 'Running ' + (kindLabel || 'client') + ' v' + ver + '; server is v' + refVer + ' (run agy-family update)')
    : (lang === 'zh'
        ? '当前 ' + (kindLabel || '客户端') + ' 版本 v' + ver + (refVer ? '（已是最新）' : '')
        : 'Client ' + (kindLabel || '') + ' v' + ver + (refVer ? ' (latest)' : ''));
  return '<span class="ntag ' + (isOutdated ? 'ntag-warn' : 'ntag-ver') + ' mono" title="' + esc(tip) + '">' + esc(txt) + '</span>';
}
function formatPendingMembersShort(names, maxNames) {
  const arr = Array.isArray(names)
    ? names.map((x) => String(x || '').trim()).filter(Boolean)
    : [];
  if (!arr.length) return '';
  const limit = Number(maxNames) > 0 ? Number(maxNames) : 2;
  const shown = arr.slice(0, limit).map((n) => (n.length > 16 ? n.slice(0, 15) + '…' : n));
  const sep = lang === 'zh' ? '、' : ', ';
  if (arr.length <= limit) return shown.join(sep);
  return lang === 'zh'
    ? shown.join(sep) + ' 等 ' + arr.length + ' 人'
    : shown.join(sep) + ' +' + (arr.length - limit);
}
function manualLockSummary(lock) {
  const zh = lang === 'zh';
  const pool = lock.manualPool === 'thirdParty' ? 'Claude' : lock.manualPool === 'gemini' ? 'Gemini' : '';
  const scope = pool || (zh ? '全部模型池' : 'All pools');
  const expiry = lock.until ? (zh ? '至 ' : 'Until ') + fmtBoardTime(lock.until) : (zh ? '等待手动解除' : 'Until manually released');
  const combined = lock.automaticLock?.locked && (lock.lockedPools?.length || 0) > 1;
  return [(zh ? '手动暂停 ' : 'Manual pause · ') + scope, lock.reason, expiry,
    combined ? (zh ? '另一池受自动策略限制' : 'Other pool restricted by policy') : ''].filter(Boolean).join(' · ');
}
function renderMemberLockTag(lockInfo, opts) {
  if (!lockInfo) return '';
  const lockSvg = '<span class="ntag-lock-ico" aria-hidden="true"><svg width="10" height="10" viewBox="0 0 16 16" fill="none"><rect x="3" y="7" width="10" height="7" rx="1.8" stroke="currentColor" stroke-width="1.6"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></span>';
  const clockSvg = '<span class="ntag-lock-ico" aria-hidden="true"><svg width="10" height="10" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.5"/><path d="M8 4.8V8.2L10.3 9.7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></span>';
  const pendingArr = Array.isArray(lockInfo.pendingMembers)
    ? lockInfo.pendingMembers.map((x) => String(x || '').trim()).filter(Boolean)
    : [];
  const pendingShort = formatPendingMembersShort(pendingArr, 2);
  const pendingFull = pendingArr.join(lang === 'zh' ? '、' : ', ');
  if (lockInfo.locked) {
    const scopedPool = Array.isArray(lockInfo.lockedPools) && lockInfo.lockedPools.length === 1 ? lockInfo.lockedPools[0] : null;
    const isManual = lockInfo.source === 'manual';
    const label = isManual
      ? t('lockedTag') + (lockInfo.manualPool ? ' · ' + (lockInfo.manualPool === 'gemini' ? 'Gemini' : 'Claude') : '')
      : scopedPool === 'thirdParty'
        ? (lang === 'zh' ? '已自动锁（仅限 Claude 池）' : 'Auto-locked (Claude only)')
        : scopedPool === 'gemini'
          ? (lang === 'zh' ? '已自动锁（仅限 Gemini 池）' : 'Auto-locked (Gemini only)')
          : t('autoLockedTag');
    let tip = isManual
      ? manualLockSummary(lockInfo)
      : scopedPool === 'thirdParty'
        ? (lang === 'zh' ? 'Claude 池超额自动锁定（Gemini 池仍可正常使用，重置后自动恢复）' : 'Claude auto-locked (Gemini pool remains usable until reset)')
        : scopedPool === 'gemini'
          ? (lang === 'zh' ? 'Gemini 池超额自动锁定（Claude 池仍可正常使用，重置后自动恢复）' : 'Gemini auto-locked (Claude pool remains usable until reset)')
          : (lang === 'zh' ? '超额自动锁定（重置后自动恢复）' : 'Auto-locked due to quota limit');
    if (!isManual && lockInfo.provisional) {
      tip += lang === 'zh'
        ? '；基于当前大量已上报消耗触发，待 ' + (pendingFull || '其他成员') + ' 同步后若核实未超额将自动解除'
        : '; triggered by substantial reported usage, and auto-releases if ' + (pendingFull || 'unsynced peers') + ' sync and bring share under 100%';
    }
    if (!isManual && lockInfo.reason) tip += ' · ' + lockInfo.reason;
    return '<span class="ntag ntag-over" title="' + esc(tip) + '">' + lockSvg + '<span>' + esc(label) + '</span></span>';
  }
  if (lockInfo.deferred) {
    const defPools = Array.isArray(lockInfo.deferredPools) ? lockInfo.deferredPools : [];
    const poolPrefix = defPools.length === 1
      ? (defPools[0] === 'thirdParty' ? 'Claude ' : 'Gemini ')
      : '';
    if (lockInfo.deferReason === 'low-report-rate') {
      const label = lang === 'zh' ? '暂缓自动锁（费率待核实）' : 'Auto-lock held · check rate';
      const tip = poolPrefix + (lang === 'zh' ? '上报费率低于参考下限，尚未确认漏报。' : 'Reported cost per percentage point is below the usual minimum. Missing usage is unconfirmed.');
      return '<span class="ntag ntag-warn ntag-lock-note" title="' + esc(tip) + '">' + clockSvg + '<span>' + esc(label) + '</span></span>';
    }
    if (lockInfo.deferReason === 'unattributed') {
      const uPct = Number(lockInfo.unattributedPct) || 0;
      const uNoteZh = uPct > 0 ? '（已剥离 ' + uPct + '%）' : '';
      const uNoteEn = uPct > 0 ? ' (' + uPct + '% separated)' : '';
      const label = lang === 'zh'
        ? '暂缓自动锁（存在未归因消耗）'
        : 'Auto-lock held · unattributed';
      const tip = lang === 'zh'
        ? poolPrefix + '该池存在未归因消耗' + uNoteZh + '，为避免误锁已上报成员已暂缓自动锁定（管理员可在后台核查未接入设备或手动锁定）'
        : poolPrefix + 'Unattributed pool consumption detected' + uNoteEn + '; auto-lock is held to avoid locking reporting members (manager can inspect or lock manually)';
      return '<span class="ntag ntag-warn ntag-lock-note" title="' + esc(tip) + '">' + clockSvg + '<span>' + esc(label) + '</span></span>';
    }
    const label = lang === 'zh'
      ? (pendingShort ? '暂缓自动锁（待 ' + pendingShort + ' 同步）' : '暂缓自动锁（待全员同步）')
      : (pendingShort ? 'Auto-lock held · awaiting ' + pendingShort : 'Auto-lock held · awaiting sync');
    const tip = lang === 'zh'
      ? poolPrefix + '当前估算已超额，暂缓自动锁定，等待 ' + (pendingFull || '未同步成员') + ' 同步核实（管理员也可在后台手动锁定）'
      : poolPrefix + 'Estimated over quota; auto-lock held while awaiting sync from ' + (pendingFull || 'unsynced members') + ' (manager can still lock manually)';
    return '<span class="ntag ntag-warn ntag-lock-note" title="' + esc(tip) + '">' + clockSvg + '<span>' + esc(label) + '</span></span>';
  }
  if (opts && opts.showExempt && lockInfo.mode === 'unlocked') {
    return '<span class="ntag ntag-good">' + esc(t('exemptTag')) + '</span>';
  }
  return '';
}
let lastBoardMembers = {};
let pendingAdminTab = '';
let pendingAdminFocus = '';
let currentAdminTab = 'members';
// Cursor DESIGN.md signature AI-timeline pastel palette for in-product visualizations
const CURSOR_TIMELINE_COLORS = ['#dfa88f', '#9fc9a2', '#9fbbe0', '#c0a8dd', '#c08532', '#a09c92'];

const searchParams = new URLSearchParams(location.search);
const searchKey = searchParams.get('key');
let urlKey = searchKey || localStorage.getItem('agf_view_key') || '';
if (searchKey) {
  localStorage.setItem('agf_view_key', searchKey);
  searchParams.delete('key');
  const nextQs = searchParams.toString();
  try {
    history.replaceState(null, '', location.pathname + (nextQs ? '?' + nextQs : '') + location.hash);
  } catch {}
}

const hashMeMatch = (location.hash || '').match(/me=([^&]+)/);
let myMemberId = hashMeMatch ? decodeURIComponent(hashMeMatch[1]) : (localStorage.getItem('agf_me_id') || '');
if (hashMeMatch) localStorage.setItem('agf_me_id', myMemberId);

function viewHeaders() {
  return urlKey ? { 'X-View-Key': urlKey } : {};
}

function applyTheme() {
  document.documentElement.dataset.theme = theme;
  const tb = document.getElementById('themeBtn');
  if (tb) {
    tb.innerHTML = theme === 'dark'
      ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="4.2" stroke="currentColor" stroke-width="1.8"/><path d="M12 2.8V5M12 19V21.2M4.8 4.8L6.4 6.4M17.6 17.6L19.2 19.2M2.8 12H5M19 12H21.2M4.8 19.2L6.4 17.6M17.6 6.4L19.2 4.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>'
      : '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M20.2 14.5A8.2 8.2 0 0 1 9.5 3.8A8.5 8.5 0 1 0 20.2 14.5Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>';
    const themeTip = theme === 'dark'
      ? (lang === 'zh' ? '切换浅色模式' : 'Light mode')
      : (lang === 'zh' ? '切换深色模式' : 'Dark mode');
    tb.setAttribute('data-tip', themeTip);
    tb.title = themeTip;
    tb.setAttribute('aria-label', themeTip);
  }
}
applyTheme();

function normalizeClientCleanModeConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const [k, def] of Object.entries(DEFAULT_CLEAN_MODE_CFG)) {
    out[k] = typeof src[k] === 'boolean' ? src[k] : def;
  }
  return out;
}

function applyCleanMode() {
  const root = document.documentElement;
  root.dataset.cleanMode = cleanMode ? 'on' : 'off';
  const cfg = normalizeClientCleanModeConfig(cleanModeConfig);
  cleanModeConfig = cfg;
  root.dataset.cmKpiMaster = cfg.kpiMaster ? 'show' : 'hide';
  root.dataset.cmKpiTotal = cfg.kpiTotal ? 'show' : 'hide';
  root.dataset.cmKpiQuota = cfg.kpiQuota ? 'show' : 'hide';
  root.dataset.cmKpiCache = cfg.kpiCache ? 'show' : 'hide';
  root.dataset.cmRibbon = cfg.ribbon ? 'show' : 'hide';
  root.dataset.cmChart = cfg.chart ? 'show' : 'hide';
  root.dataset.cmModels = cfg.models ? 'show' : 'hide';
  root.dataset.cmBanners = cfg.banners ? 'show' : 'hide';
  root.dataset.cmFooter = cfg.footer ? 'show' : 'hide';
  const anyKpi = cfg.kpiMaster || cfg.kpiTotal;
  const anyTelemetry = cfg.kpiQuota || cfg.kpiCache || cfg.chart || cfg.models;
  root.dataset.cmAnyKpi = anyKpi ? 'show' : 'hide';
  root.dataset.cmAnyTelemetry = anyTelemetry ? 'show' : 'hide';
  const btn = document.getElementById('cleanModeBtn');
  if (btn) {
    btn.classList.toggle('is-active', cleanMode);
    btn.setAttribute('aria-pressed', cleanMode ? 'true' : 'false');
    const lbl = btn.querySelector('#cleanModeBtnLabel');
    if (lbl) lbl.textContent = cleanMode ? (lang === 'zh' ? '完整' : 'Full') : (lang === 'zh' ? '清爽' : 'Clean');
    const tip = cleanMode
      ? (lang === 'zh' ? '清爽模式 · 点击切回完整模式' : 'Clean mode · Switch to full view')
      : (lang === 'zh' ? '完整模式 · 点击切换为清爽模式' : 'Full mode · Switch to clean view');
    btn.setAttribute('data-tip', tip);
    btn.title = tip;
    btn.setAttribute('aria-label', tip);
    const svg = cleanMode
      ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M9 4H5a1 1 0 0 0-1 1v4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M4 15v4a1 1 0 0 0 1 1h4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><rect x="8.5" y="8.5" width="7" height="7" rx="1.5" stroke="currentColor" stroke-width="1.6"/></svg>'
      : '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3" stroke="currentColor" stroke-width="1.7"/><path d="M4 10H20M10 10V20" stroke="currentColor" stroke-width="1.6"/></svg>';
    const sr = '<span class="sr-only" id="cleanModeBtnLabel">' + (cleanMode ? (lang === 'zh' ? '完整' : 'Full') : (lang === 'zh' ? '清爽' : 'Clean')) + '</span>';
    btn.innerHTML = svg + sr;
  }
  if (typeof layoutShareLegend === 'function') {
    requestAnimationFrame(() => layoutShareLegend());
  }
}
applyCleanMode();

const t = (k) => (I18N[lang] && I18N[lang][k]) || I18N.en[k] || k;
const esc = (s) => String(s ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const fmtUsd = (n) => '$' + (Number(n) || 0).toFixed(2);
const fmtPct = (pct, val) => (Number(val) > 0 && Number(pct) < 0.1 ? '<0.1%' : (Number(pct) || 0) + '%');
const fmtMoney = (n, cur) => {
  const sym = { USD: '$', CNY: '¥', EUR: '€', JPY: '¥' }[cur || 'USD'] || '$';
  const v = Number(n) || 0;
  return sym + (cur === 'JPY' ? Math.round(v) : v.toFixed(2));
};
const fmtTok = (n) => {
  n = Number(n) || 0;
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(n);
};
const fmtAgo = (ts) => {
  if (!ts) return t('never');
  const diff = Math.max(0, Date.now() - ts);
  const m = Math.floor(diff / 60000);
  if (m < 1) return lang === 'zh' ? '刚刚' : 'just now';
  if (m < 60) return lang === 'zh' ? m + ' 分钟前' : m + 'm ago';
  const h = Math.floor(m / 60);
  if (h < 24) return lang === 'zh' ? h + ' 小时前' : h + 'h ago';
  const d = Math.floor(h / 24);
  return lang === 'zh' ? d + ' 天前' : d + 'd ago';
};

let toastTimer = null;
function showToast(message, kind = 'ok') {
  const box = document.getElementById('toast');
  const txt = document.getElementById('toastText');
  if (!box || !txt) return;
  txt.textContent = message;
  box.className = 'toast show' + (kind === 'err' ? ' err' : '');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    box.classList.remove('show');
  }, 2400);
}

async function copyText(str) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(str);
      return true;
    } catch {
      // Fall through to legacy textarea selection copy.
    }
  }
  const ta = document.createElement('textarea');
  ta.value = str;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-9999px';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } finally {
    document.body.removeChild(ta);
  }
  if (!ok) throw new Error('Clipboard unavailable');
  return true;
}

function updateAdminHeaderTitle() {
  const map = { members: 'tabMembers', master: 'tabMaster', snapshots: 'tabSnapshots', billing: 'tabBilling', rules: 'tabRules', notify: 'tabNotify', privacy: 'tabPrivacy', audit: 'tabAudit' };
  const el = document.getElementById('adminActiveTitle');
  if (el) el.textContent = hasAdminAuth() ? t(map[currentAdminTab] || 'adminPanel') : t('adminPanel');
}

// Subscription mode: "G x% · C y%" when a member's two weekly pools have different shares,
// "∞" when every available pool is unlimited, else ''.
function splitPoolShareText(m) {
  const gp = m?.subscriptionUsage?.gemini;
  const cp = m?.subscriptionUsage?.thirdParty;
  const avail = [gp, cp].filter((p) => p?.available);
  if (avail.length > 0 && avail.every((p) => p.unlimited)) return '∞';
  const g = gp?.unlimited ? '∞' : gp?.quotaPct;
  const c = cp?.unlimited ? '∞' : cp?.quotaPct;
  if (g == null || c == null || g === c) return '';
  return 'G ' + g + (g === '∞' ? '' : '%') + ' · C ' + c + (c === '∞' ? '' : '%');
}

function fmtResetCountdown(ms) {
  if (!ms || !Number.isFinite(Number(ms)) || Number(ms) <= 0) return '';
  const mins = Math.ceil(Number(ms) / 60000);
  if (mins < 60) return mins + 'm';
  const h = Math.floor(mins / 60);
  const remM = mins % 60;
  if (h < 24) return remM > 0 ? h + 'h' + remM + 'm' : h + 'h';
  const d = Math.floor(h / 24);
  const remH = h % 24;
  return remH > 0 ? d + 'd' + remH + 'h' : d + 'd';
}

function fmtBoardTime(ms, offsetMin = boardTzOffsetMin) {
  const d = new Date(Number(ms) + Number(offsetMin) * 60_000);
  if (!ms || !Number.isFinite(d.getTime())) return '';
  const iso = d.toISOString();
  return iso.slice(5, 10).replace('-', '/') + ' ' + iso.slice(11, 16);
}
function renderDeviceActivity(device) {
  const zh = lang === 'zh';
  const unknown = zh ? '未知' : 'Unknown';
  const d = device.diagnostics || {};
  const triggers = {
    stop: zh ? 'Stop 钩子' : 'Stop hook', manual: zh ? '手动同步' : 'Manual sync',
    slash: '/family', watch: 'sync --watch', join: zh ? '加入家庭组' : 'Join',
    retry: zh ? '队列重试' : 'Queue retry',
  };
  const trigger = Object.hasOwn(triggers, d.trigger) ? triggers[d.trigger] : unknown;
  const rows = [
    [zh ? '用量截至' : 'Usage through', device.usageThroughAt],
    [zh ? '最近采集' : 'Last scan', d.collectedAt],
    [zh ? '成功上传' : 'Last upload', d.uploadedAt],
    [zh ? '提交的已核验读数' : 'Verified quota reading', d.quotaAt],
    [zh ? '请求前检查' : 'Pre-invocation check', d.preInvocationAt],
    [zh ? '收到策略' : 'Policy received', d.policyReceivedAt],
  ];
  return '<details class="device-activity"><summary>' +
    esc((zh ? '设备诊断 · 触发方式 ' : 'Device activity · Trigger ') + trigger) + '</summary>' +
    '<dl>' + rows.map(([name, at]) => '<div><dt>' + esc(name) + '</dt><dd>' + esc(fmtBoardTime(at) || unknown) + '</dd></div>').join('') +
    '</dl><p>' + esc(zh
      ? '检查和策略时间由客户端在下次同步时报告。在线和同步间隔都不能证明拦截正在运行。'
      : 'Checks and policy receipts are reported on the next sync. Presence and sync intervals do not confirm enforcement.') +
    '</p></details>';
}
function fmtBoardClock(ms) {
  return new Date(Number(ms) + boardTzOffsetMin * 60_000).toISOString().slice(11, 19);
}
function fmtResetTimeShort(resetAtMs, withDate) {
  const time = fmtBoardTime(resetAtMs);
  return withDate ? time : time.slice(6);
}

function usageStartHour(ms) {
  return Math.floor(ms / 3_600_000) * 3_600_000;
}
function usageStartHint(ms, tzMin = boardTzOffsetMin) {
  if (!(ms > 0)) return '';
  const time = fmtBoardTime(usageStartHour(ms), tzMin);
  return lang === 'zh'
    ? '实际从 ' + time + ' 起计，可能包含该小时内早于所选时间的用量。'
    : 'Usage counts from ' + time + ', including earlier activity in the same hour.';
}

function quotaWindowInfo(mq, key) {
  const zh = lang === 'zh';
  const origin = mq.windowSource?.[key] || mq.source;
  const source = ({
    'agy-usage': 'agy usage', 'agy-family-statusline': 'agy statusLine', 'agy-bar-cache': 'agy-bar',
    'agy-profile-usage': zh ? '独立授权 · 手动刷新' : 'Saved login · On demand',
    'agy-profile-statusline': zh ? '独立授权 · 自动同步' : 'Saved login · Automatic',
    'cloud-code': 'Cloud Code', manual: zh ? '手动录入' : 'Manual',
  })[origin] || (zh ? '家庭组同步' : 'Family sync');
  const observed = mq.windowObservedAt?.[key] || mq.observedAt;
  const stale = mq.windowStale?.[key] ?? mq.stale;
  const verified = mq.windowVerified?.[key] !== false;
  const label = !verified ? (zh ? '未核验' : 'Unverified') : stale ? (zh ? '已过期' : 'Stale') :
    origin === 'manual' ? (zh ? '管理员' : 'Admin') : (zh ? '已核验' : 'Verified');
  return { warn: stale || !verified, text: [source, fmtAgo(observed), label].join(' · '),
    time: fmtBoardTime(observed) };
}
function quotaTierLabel(mq) {
  return mq.planTier && !mq.planTierReference ? mq.planTier : (lang === 'zh' ? '套餐待核验' : 'Plan unconfirmed');
}
function quotaTierReference(mq) {
  if (!mq.planTierReference) return '';
  return [lang === 'zh' ? '成员参考' : 'Member reference', mq.planTier, fmtAgo(mq.planTierReference.observedAt)].join(' · ');
}
function quotaReadings(mq) {
  const list = [];
  for (const [key, prefix, name] of [['gemini', 'gemini', 'Gemini'], ['thirdParty', '3p', 'Claude']]) {
    for (const [field, duration, zh, en] of [['weekly', 'weekly', '周池', 'weekly'], ['fiveHour', '5h', '5 小时', '5h']]) {
      const id = prefix + '-' + duration;
      const pct = mq?.[key]?.[field + 'Pct'];
      const observedAt = pct == null ? null : mq?.windowObservedAt?.[id] || mq?.observedAt;
      list.push({ id, label: name + ' ' + (lang === 'zh' ? zh : en), pct, observedAt,
        resetAt: mq?.[key]?.[field + 'ResetAt'],
        usable: pct != null && mq?.windowVerified?.[id] !== false && !(mq?.windowStale?.[id] ?? mq?.stale) });
    }
  }
  return list;
}
function mqHealthCls(pct) {
  if (pct === null || pct === undefined) return '';
  const n = Number(pct);
  if (n <= 0.5) return 'limited';
  if (n <= 20) return 'low';
  return 'ok';
}

function applyI18n() {
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  const setDockTip = (id, label) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.setAttribute('data-tip', label);
    el.title = label;
    el.setAttribute('aria-label', label);
  };
  const langTip = lang === 'zh' ? '切换为 English' : 'Switch to 中文';
  const langLbl = document.getElementById('langBtnLabel');
  if (langLbl) langLbl.textContent = lang === 'zh' ? 'EN' : '中文';
  setDockTip('langBtn', langTip);
  setDockTip('guideBtn', t('guideBtn'));
  setDockTip('exportCsvBtn', t('exportCsv'));
  setDockTip('adminBtn', t('admin'));
  const themeTip = theme === 'dark'
    ? (lang === 'zh' ? '切换浅色模式' : 'Light mode')
    : (lang === 'zh' ? '切换深色模式' : 'Dark mode');
  setDockTip('themeBtn', themeTip);
  applyCleanMode();
  document.querySelector('th.col-share').title = t('reportedShareHelp');
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const k = el.getAttribute('data-i18n');
    if (I18N[lang][k]) el.textContent = I18N[lang][k];
  });
  const pt = document.getElementById('rangePresetsTitle');
  if (pt) pt.textContent = lang === 'zh' ? '快捷范围' : 'Presets';
  const yb = document.getElementById('presetYesterdayBtn');
  if (yb) yb.textContent = lang === 'zh' ? '昨日' : 'Yesterday';
  const ab = document.getElementById('calApplyBtn');
  if (ab) ab.textContent = lang === 'zh' ? '应用' : 'Apply';
  const newQuotaEl = document.getElementById('newQuotaPct');
  if (newQuotaEl) {
    newQuotaEl.placeholder = lang === 'zh' ? '留空自动均分 · 0 = 仅网页端不分配' : 'Blank = auto-equal · 0 = web-only (no share)';
  }
  const tpBtn = document.getElementById('togglePricingEditorBtn');
  if (tpBtn) tpBtn.textContent = lang === 'zh' ? '查看 / 自定义单价与倍率' : 'View / Edit rates & weights';
  const psIn = document.getElementById('pricingSearchInput');
  if (psIn) psIn.placeholder = lang === 'zh' ? '搜索模型（如 gemini-4 / opus / flash）' : 'Search models (e.g. gemini-4 / opus / flash)';
  const puCap = document.getElementById('pricingUnitCaption');
  if (puCap) puCap.textContent = lang === 'zh' ? '$/1M In / Out / Cache · 额度倍率 ×' : '$/1M In / Out / Cache · Quota weight ×';
  if (typeof renderPricingEditor === 'function' && document.getElementById('pricingEditorBox')?.classList.contains('open')) {
    renderPricingEditor();
  }
  const advSum = document.getElementById('advancedRulesSummary');
  if (advSum) advSum.textContent = lang === 'zh' ? '高级设置（时区 / 预警 / 离线 / 最低版本门禁 / 查看密码）' : 'Advanced (Timezone / Warn / Offline / Min Version / View Key)';
  const mqDesc = document.getElementById('masterCliGuideDesc');
  if (mqDesc) {
    mqDesc.textContent = lang === 'zh'
      ? '主号设备下次同步时领取刷新请求，10 分钟内有效。也可以在已绑定的主号或成员电脑上运行下方命令。'
      : 'The linked manager device picks up the request on its next sync. Requests expire in 10 minutes. To refresh immediately, run the command on a linked manager or member computer.';
  }
  const arSel = document.getElementById('autoRefreshSelect');
  if (arSel) {
    arSel.title = lang === 'zh' ? '页面自动刷新间隔' : 'Auto-refresh interval';
    arSel.setAttribute('aria-label', arSel.title);
    const offOpt = arSel.querySelector('option[value="0"]');
    if (offOpt) offOpt.textContent = lang === 'zh' ? '关闭' : 'Off';
  }
  const rfBtn = document.getElementById('refreshBtn');
  if (rfBtn) rfBtn.title = lang === 'zh' ? '立即刷新' : 'Refresh now';
  const updLine = document.getElementById('updatedLine');
  if (updLine) {
    updLine.title = lang === 'zh'
      ? '页面最后刷新时间（看板时区）。展开待核对项可查看设备用量同步进度。'
      : 'Last refresh in the board time zone. Expand pending items to see device upload progress.';
  }
  const minVerEl = document.getElementById('setMinClientVer');
  if (minVerEl) {
    minVerEl.placeholder = lang === 'zh'
      ? '选择版本 / 输入筛选 / latest（留空不限制）'
      : 'Pick version / type to filter / latest (blank = off)';
  }
  const clearMinBtn = document.getElementById('clearMinClientVerBtn');
  if (clearMinBtn) {
    const lbl = lang === 'zh' ? '清空（不限制）' : 'Clear (unrestricted)';
    clearMinBtn.title = lbl;
    clearMinBtn.setAttribute('aria-label', lbl);
  }
  const toggleMinBtn = document.getElementById('toggleMinClientVerBtn');
  if (toggleMinBtn) {
    const lbl = lang === 'zh' ? '展开版本列表' : 'Toggle version list';
    toggleMinBtn.title = lbl;
    toggleMinBtn.setAttribute('aria-label', lbl);
  }
  syncCustomSelects();
  if (typeof syncMinClientVerUi === 'function') syncMinClientVerUi();
  if (typeof syncRulesControlsUi === 'function') syncRulesControlsUi();
  updateRangeTriggerLabel(lastBoardData?.window || null);
  updateAdminHeaderTitle();
  syncDisplayedVersion(boardServerVersion || adminServerVersion || DEFAULT_SERVER_VERSION);
  renderGuideBody();
  if (document.getElementById('upgradeOverlay')?.classList.contains('open')) {
    renderUpgradeModal();
  }
  const uTitle = document.getElementById('upgradeModalTitle');
  if (uTitle) uTitle.textContent = lang === 'zh' ? '版本与更新' : 'Version & Updates';
  const dhUrlLbl = document.getElementById('deployHookUrlLbl');
  if (dhUrlLbl) dhUrlLbl.textContent = lang === 'zh' ? '一键云端部署 Hook URL（选填 · 仅 HTTPS）' : 'One-click Deploy Hook URL (optional · HTTPS only)';
  const dhHint = document.getElementById('deployHookHint');
  if (dhHint) dhHint.textContent = lang === 'zh'
    ? '支持 Cloudflare Workers Builds Deploy Hook、Docker Watchtower / Coolify / Portainer 等 Webhook；配置后点击左上角版本号即可一键触发更新部署。'
    : 'Supports Cloudflare Workers Builds Deploy Hook, Docker Watchtower / Coolify / Portainer webhooks. Once configured, click the version badge to trigger cloud upgrades.';
  const dhTokLbl = document.getElementById('deployHookTokenLbl');
  if (dhTokLbl) dhTokLbl.textContent = lang === 'zh' ? 'Deploy Hook Bearer Token（选填 · 仅服务端保存）' : 'Deploy Hook Bearer Token (optional · stored server-side only)';
  const dhClrBtn = document.getElementById('clearDeployHookTokenBtn');
  if (dhClrBtn) dhClrBtn.textContent = lang === 'zh' ? '清除已存 Token' : 'Clear saved token';
  const vkInp = document.getElementById('setViewKey');
  if (vkInp && !vkInp.dataset.customPlaceholder) {
    vkInp.placeholder = lang === 'zh' ? '留空不加密' : 'Leave blank for public';
  }
  const dhTokInp = document.getElementById('setDeployHookToken');
  if (dhTokInp && !pendingClearDeployHookToken) {
    dhTokInp.placeholder = lang === 'zh' ? '留空不传或保持已存 Token' : 'Leave blank or keep saved token';
  }
  const whSel = document.getElementById('setWebhookType');
  if (whSel) {
    const autoOpt = whSel.querySelector('option[value="auto"]');
    if (autoOpt) autoOpt.textContent = lang === 'zh' ? '自动识别' : 'Auto-detect';
    const ddOpt = whSel.querySelector('option[value="dingtalk"]');
    if (ddOpt) ddOpt.textContent = lang === 'zh' ? '钉钉' : 'DingTalk';
    const wcOpt = whSel.querySelector('option[value="wecom"]');
    if (wcOpt) wcOpt.textContent = lang === 'zh' ? '企业微信' : 'WeCom';
    updateCustomSelectTrigger(whSel);
  }
}

function getEffectiveUpdateState(cleanCur) {
  const latest = String(releaseCheckInfo?.latestVersion || '').replace(/^v/i, '').trim();
  const hasUpdate = Boolean(releaseCheckInfo?.hasUpdate && latest && compareSemver(latest, cleanCur) > 0);
  return { latest: latest || cleanCur, hasUpdate };
}

function syncDisplayedVersion(ver) {
  const clean = String(ver || '').replace(/^v/i, '').trim() || DEFAULT_SERVER_VERSION;
  const { latest, hasUpdate } = getEffectiveUpdateState(clean);
  const badge = document.getElementById('boardVersionBadge');
  if (badge) {
    badge.classList.toggle('has-update', hasUpdate);
    if (hasUpdate) {
      badge.innerHTML =
        '<span class="ver-update-dot" aria-hidden="true"></span>' +
        '<span><span class="ver-cur-from">v' + esc(clean) + ' → </span><span class="ver-up-arr">↑</span>v' + esc(latest) + '</span>';
      badge.title = lang === 'zh'
        ? '发现新版本 v' + latest + ' · 点击查看并更新部署'
        : 'Update available: v' + latest + ' · Click to upgrade';
    } else {
      badge.textContent = 'v' + clean;
      badge.title = lang === 'zh'
        ? '当前版本 v' + clean + ' · 点击检查更新'
        : 'Current version v' + clean + ' · Click to check updates';
    }
  }
  const foot = document.getElementById('footerVersion');
  if (foot) foot.textContent = 'agy-family v' + clean + ' · MIT';
  const sideVer = document.getElementById('adminSidebarVersion');
  if (sideVer) {
    sideVer.classList.toggle('has-update', hasUpdate);
    sideVer.textContent = hasUpdate
      ? (lang === 'zh' ? 'v' + clean + ' · 新版 v' + latest : 'v' + clean + ' → v' + latest)
      : (lang === 'zh' ? '当前版本 v' : 'Version v') + clean;
  }
  if (typeof syncMinClientVerUi === 'function') syncMinClientVerUi();
}

async function fetchLatestReleaseInfo(opts) {
  const force = Boolean(opts && opts.force);
  const headers = {};
  if (urlKey) headers['X-View-Key'] = urlKey;
  if (adminKey) headers['X-Admin-Key'] = adminKey;
  try {
    const res = await fetch('/api/release/latest' + (force ? '?force=1' : ''), {
      credentials: 'same-origin',
      cache: 'no-store',
      headers,
    });
    if (!res.ok) return null;
    const data = await res.json();
    releaseCheckInfo = data;
    syncDisplayedVersion(data.currentVersion || boardServerVersion || adminServerVersion || DEFAULT_SERVER_VERSION);
    if (document.getElementById('upgradeOverlay')?.classList.contains('open')) {
      renderUpgradeModal();
    }
    return data;
  } catch {
    return null;
  }
}

function stopUpgradeHealthPoll() {
  if (upgradePollTimer) {
    clearTimeout(upgradePollTimer);
    upgradePollTimer = null;
  }
}

function startUpgradeHealthPoll(prevVer) {
  stopUpgradeHealthPoll();
  let attempts = 0;
  const maxAttempts = 36;
  const pollOnce = async () => {
    attempts += 1;
    try {
      const r = await fetch('/health', { cache: 'no-store', credentials: 'same-origin' });
      if (r.ok) {
        const d = await r.json();
        const nextVer = String(d?.version || '').replace(/^v/i, '').trim();
        if (nextVer && compareSemver(nextVer, prevVer) > 0) {
          stopUpgradeHealthPoll();
          boardServerVersion = nextVer;
          if (releaseCheckInfo) {
            releaseCheckInfo.currentVersion = nextVer;
            releaseCheckInfo.hasUpdate = Boolean(
              releaseCheckInfo.latestVersion && compareSemver(releaseCheckInfo.latestVersion, nextVer) > 0,
            );
          }
          upgradePollState = { phase: 'done', newVersion: nextVer, msg: '' };
          syncDisplayedVersion(nextVer);
          if (document.getElementById('upgradeOverlay')?.classList.contains('open')) {
            renderUpgradeModal();
          }
          showToast(lang === 'zh' ? '看板已更新至 v' + nextVer : 'Board upgraded to v' + nextVer);
          return;
        }
      }
    } catch {}
    if (attempts >= maxAttempts) {
      stopUpgradeHealthPoll();
      upgradePollState = {
        phase: 'err',
        msg: lang === 'zh'
          ? '部署已触发，但等待 3 分钟尚未检测到新版本号上线，请到 Cloudflare / Docker 构建日志确认或稍后刷新页面。'
          : 'Deploy triggered, but no newer version appeared after 3 minutes. Check build logs or refresh later.',
      };
      if (document.getElementById('upgradeOverlay')?.classList.contains('open')) {
        renderUpgradeModal();
      }
      return;
    }
    upgradePollTimer = setTimeout(pollOnce, 5000);
  };
  upgradePollTimer = setTimeout(pollOnce, 5000);
}

function renderUpgradeModal() {
  const el = document.getElementById('upgradeBody');
  if (!el) return;
  const curVer = String(boardServerVersion || adminServerVersion || releaseCheckInfo?.currentVersion || DEFAULT_SERVER_VERSION).replace(/^v/i, '').trim();
  const { latest, hasUpdate } = getEffectiveUpdateState(curVer);
  const relUrl = String(releaseCheckInfo?.releaseUrl || 'https://github.com/xy-tuoren/agy-family/releases');
  const safeRelUrl = relUrl.startsWith('https://github.com/') ? relUrl : 'https://github.com/xy-tuoren/agy-family/releases';
  const checkedTxt = releaseCheckInfo?.checkedAt
    ? (lang === 'zh' ? '上次检查 ' : 'Checked ') + fmtAgo(releaseCheckInfo.checkedAt)
    : (lang === 'zh' ? '正在检查最新版本…' : 'Checking latest release…');
  const hookReady = Boolean(hasAdminAuth() && releaseCheckInfo?.deployHookConfigured);
  const hookHost = String(releaseCheckInfo?.deployHookHost || '');
  const serverCmd = 'agy-family update --server';
  const cliCmd = 'agy-family update';
  const aiPrompt = lang === 'zh'
    ? '请帮我在本机终端运行 agy-family update --server，把 agy-family CLI 和云端面板一起升级到最新版本。'
    : 'Please run agy-family update --server in my terminal to upgrade both agy-family CLI and my hosted board to the latest version.';

  let heroCls = 'upg-hero';
  let verLineHtml = '';
  if (hasUpdate) {
    heroCls += ' is-update';
    verLineHtml =
      '<span class="mono">v' + esc(curVer) + '</span>' +
      '<span class="upg-ver-arrow">→</span>' +
      '<span class="mono upg-ver-new">v' + esc(latest) + '</span>' +
      '<span class="ntag ntag-warn">' + esc(lang === 'zh' ? '发现新版本' : 'Update available') + '</span>';
  } else if (releaseCheckInfo && releaseCheckInfo.ok) {
    heroCls += ' is-latest';
    verLineHtml =
      '<span class="mono">v' + esc(curVer) + '</span>' +
      '<span class="ntag ntag-good">' + esc(lang === 'zh' ? '已是最新' : 'Up to date') + '</span>';
  } else {
    verLineHtml = '<span class="mono">v' + esc(curVer) + '</span>';
  }

  let pollHtml = '';
  if (upgradePollState) {
    if (upgradePollState.phase === 'running') {
      pollHtml =
        '<div class="upg-deploy-status show is-running">' +
          '<span style="display:inline-flex;align-items:center;gap:8px"><span class="inline-spin"></span><span>' + esc(upgradePollState.msg) + '</span></span>' +
        '</div>';
    } else if (upgradePollState.phase === 'done') {
      pollHtml =
        '<div class="upg-deploy-status show is-done">' +
          '<span>' + esc(lang === 'zh' ? '已成功更新至 v' + upgradePollState.newVersion : 'Upgraded to v' + upgradePollState.newVersion) + '</span>' +
          '<button type="button" class="btn btn-sm btn-primary" id="reloadAfterUpgradeBtn">' + esc(lang === 'zh' ? '立即刷新页面' : 'Reload page') + '</button>' +
        '</div>';
    } else if (upgradePollState.phase === 'err') {
      pollHtml =
        '<div class="upg-deploy-status show is-err"><span>' + esc(upgradePollState.msg) + '</span></div>';
    }
  }

  let serverActionHtml = '';
  if (hookReady) {
    serverActionHtml =
      '<div class="upg-deploy-box">' +
        '<div>' +
          '<div style="font-size:12px;font-weight:600;color:var(--ink)">' + esc(lang === 'zh' ? '已接入一键云端部署 Hook' : 'Cloud Deploy Hook connected') + '</div>' +
          '<div class="mono" style="font-size:11px;color:var(--muted);margin-top:2px">' + esc(hookHost || 'HTTPS Webhook') + '</div>' +
        '</div>' +
        '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">' +
          '<button type="button" class="btn btn-sm" id="jumpDeployHookBtn">' + esc(lang === 'zh' ? '修改配置' : 'Edit') + '</button>' +
          '<button type="button" class="btn btn-sm btn-primary" id="triggerServerUpgradeBtn"' + (upgradePollState?.phase === 'running' ? ' disabled' : '') + '>' +
            esc(lang === 'zh' ? (hasUpdate ? '一键更新部署 v' + latest : '立即触发重新部署') : (hasUpdate ? 'Deploy v' + latest : 'Trigger redeploy')) +
          '</button>' +
        '</div>' +
      '</div>' +
      pollHtml +
      '<div class="upg-cmd-row">' +
        '<div class="code-block mono">' + esc(serverCmd) + '</div>' +
        '<button type="button" class="btn btn-sm" data-recovery-copy="' + esc(serverCmd) + '">' + esc(lang === 'zh' ? '复制终端命令' : 'Copy CLI cmd') + '</button>' +
      '</div>';
  } else {
    serverActionHtml =
      '<div class="upg-cmd-row">' +
        '<div class="code-block mono">' + esc(serverCmd) + '</div>' +
        '<button type="button" class="btn btn-sm" data-recovery-copy="' + esc(serverCmd) + '">' + esc(lang === 'zh' ? '复制命令' : 'Copy') + '</button>' +
        '<button type="button" class="btn btn-sm" data-recovery-copy="' + esc(aiPrompt) + '">' + esc(lang === 'zh' ? '复制 AI 指令' : 'Copy AI prompt') + '</button>' +
      '</div>' +
      '<div class="upg-hook-tip">' +
        '<span>' + esc(lang === 'zh'
          ? '想直接在网页里点一下就自动部署？可配置 Cloudflare Builds / Watchtower 等 Deploy Hook。'
          : 'Want 1-click browser deploy? Configure a Cloudflare Builds / Watchtower Deploy Hook.') + '</span>' +
        '<button type="button" class="btn btn-sm" id="jumpDeployHookBtn">' + esc(lang === 'zh' ? '去配置 Hook →' : 'Configure →') + '</button>' +
      '</div>';
  }

  el.innerHTML =
    '<div class="' + heroCls + '">' +
      '<div>' +
        '<div class="upg-ver-line">' + verLineHtml + '</div>' +
        '<div class="upg-hero-sub mono">' + esc(checkedTxt) + '</div>' +
      '</div>' +
      '<div class="upg-hero-actions">' +
        '<a class="btn btn-sm" href="' + esc(safeRelUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(lang === 'zh' ? '更新日志 ↗' : 'Release notes ↗') + '</a>' +
        '<button type="button" class="btn btn-sm" id="recheckReleaseBtn">' + esc(lang === 'zh' ? '重新检查' : 'Recheck') + '</button>' +
      '</div>' +
    '</div>' +
    '<div class="upg-section">' +
      '<div class="upg-sec-head">' +
        '<span class="upg-sec-title">' + esc(lang === 'zh' ? '面板服务端更新（管理员）' : 'Dashboard Server Upgrade (Manager)') + '</span>' +
        '<span class="ntag ntag-gray mono">' + esc(releaseCheckInfo?.runtime === 'cloudflare-workers' ? 'Cloudflare Workers' : 'Self-Hosted') + '</span>' +
      '</div>' +
      '<div class="upg-sec-desc">' + esc(lang === 'zh'
        ? '升级面板会完整保留所有成员、历史用量、配额规则与密钥。Docker 自托管可执行 docker compose pull && docker compose up -d。'
        : 'Upgrading keeps all members, history, rules, and keys intact. Docker hosts can run docker compose pull && docker compose up -d.') + '</div>' +
      serverActionHtml +
    '</div>' +
    '<div class="upg-section">' +
      '<div class="upg-sec-head">' +
        '<span class="upg-sec-title">' + esc(lang === 'zh' ? '成员本地 CLI 更新' : 'Member Local CLI Upgrade') + '</span>' +
      '</div>' +
      '<div class="upg-sec-desc">' + esc(lang === 'zh'
        ? '已加入成员无需重新填邀请码，终端运行一行命令即可升至最新版并刷新 Hook：'
        : 'Existing members keep their credentials; run one command to upgrade and refresh hooks:') + '</div>' +
      '<div class="upg-cmd-row">' +
        '<div class="code-block mono">' + esc(cliCmd) + '</div>' +
        '<button type="button" class="btn btn-sm" data-recovery-copy="' + esc(cliCmd) + '">' + esc(lang === 'zh' ? '复制命令' : 'Copy') + '</button>' +
      '</div>' +
    '</div>';
}

function renderGuideBody() {
  const el = document.getElementById('guideBody');
  if (!el) return;
  const curVer = String(boardServerVersion || adminServerVersion || DEFAULT_SERVER_VERSION).replace(/^v/i, '').trim();
  const upgradeCmd = 'agy-family update';
  if (lang === 'zh') {
    el.innerHTML =
      '<div class="guide-card">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">' +
          '<strong>当前版本与一键升级</strong>' +
          '<span class="ntag ntag-good mono">v' + esc(curVer) + '</span>' +
        '</div>' +
        '<div style="color:var(--body);margin-top:6px;line-height:1.6">运行以下命令即可升级并刷新已启用的 <code>/family</code> 钩子。已加入的成员无需重新填写邀请码。</div>' +
        '<div style="display:flex;align-items:center;gap:8px;margin-top:8px">' +
          '<div class="code-block mono" style="flex:1;margin:0">' + esc(upgradeCmd) + '</div>' +
          '<button type="button" class="btn" id="copyUpgradeCmdBtn" style="flex-shrink:0">复制</button>' +
        '</div>' +
        '<div style="color:var(--muted);font-size:11.5px;margin-top:6px">管理员如需连同云端看板一起升级，可执行 <code>agy-family update --server</code>。</div>' +
      '</div>' +
      '<div class="guide-card"><strong>统一 CLI 一行接入（Windows / macOS / Linux · 桌面 IDE 与 agy CLI 通用）</strong>' +
      '<div style="color:var(--body);margin-top:6px;line-height:1.6">复制家庭组管理员发来的 1 行命令在终端执行（需 Node.js ≥ 22.13），即可同时托管本机 <strong>Antigravity 桌面版 IDE + agy CLI</strong>，开启对话级自动同步并全局注册 <code>/family</code> 零 Token 指令：</div>' +
      '<div class="code-block mono">npm i -g agy-family &amp;&amp; agy-family join "agyfam://join?d=..."</div>' +
      '<div style="color:var(--muted);font-size:11.5px;margin-top:6px">在桌面 IDE 或 CLI 对话框随时输入 <code>/family</code>、<code>/family 7d</code>、<code>/family open</code>、<code>/family sync</code>、<code>/family audit</code>（0 Token 消耗）。</div></div>' +
      '<div class="guide-card"><strong>检查自动同步</strong><p>Stop 在对话结束时排队，<code>sync --watch</code> 仅在进程运行时轮询。T3 与独立 ACP 插件只触发同步。新会话开始时，支持 PreInvocation 的原生客户端才检查策略。展开设备诊断查看最近记录，或运行 <code>agy-family doctor --offline</code>。</p></div>' +
      '<div class="guide-card"><strong>账号识别与隐私</strong>' +
      '<div style="color:var(--body);margin-top:6px;line-height:1.6">客户端可能从本机凭据中读取身份信息，查询额度时可能调用官方 <code>agy</code>。绑定家庭邮箱后，会排除已识别的其他账号用量。<strong>对话、代码、文件路径和 Google 凭据不会上传到看板。</strong>用 <code>agy-family sync --dry-run</code> 可预览上报内容。</div></div>';
  } else {
    el.innerHTML =
      '<div class="guide-card">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">' +
          '<strong>Current Version &amp; One-Command Upgrade</strong>' +
          '<span class="ntag ntag-good mono">v' + esc(curVer) + '</span>' +
        '</div>' +
        '<div style="color:var(--body);margin-top:6px;line-height:1.6">Run this command to upgrade and refresh enabled <code>/family</code> hooks. Existing members keep their credentials.</div>' +
        '<div style="display:flex;align-items:center;gap:8px;margin-top:8px">' +
          '<div class="code-block mono" style="flex:1;margin:0">' + esc(upgradeCmd) + '</div>' +
          '<button type="button" class="btn" id="copyUpgradeCmdBtn" style="flex-shrink:0">Copy</button>' +
        '</div>' +
        '<div style="color:var(--muted);font-size:11.5px;margin-top:6px">Managers can run <code>agy-family update --server</code> to upgrade both the CLI and cloud board together.</div>' +
      '</div>' +
      '<div class="guide-card"><strong>Unified One-Line CLI Setup (Windows / macOS / Linux · Desktop IDE &amp; agy CLI)</strong>' +
      '<div style="color:var(--body);margin-top:6px;line-height:1.6">Run the 1-line command from your family manager (requires Node.js ≥ 22.13) to cover both <strong>Antigravity Desktop IDE and agy CLI</strong>, enable per-turn delta sync, and register <code>/family</code> everywhere:</div>' +
      '<div class="code-block mono">npm i -g agy-family &amp;&amp; agy-family join "agyfam://join?d=..."</div>' +
      '<div style="color:var(--muted);font-size:11.5px;margin-top:6px">Type <code>/family</code>, <code>/family 7d</code>, <code>/family open</code>, <code>/family sync</code>, or <code>/family audit</code> anytime in IDE or CLI with 0 tokens.</div></div>' +
      '<div class="guide-card"><strong>Check automatic sync</strong><p>Stop queues uploads after turns. <code>sync --watch</code> polls while running. T3 and custom ACP plugins only trigger sync. Native clients supporting PreInvocation check policy before a new turn. See device activity or run <code>agy-family doctor --offline</code>.</p></div>' +
      '<div class="guide-card"><strong>Account checks and privacy</strong>' +
      '<div style="color:var(--body);margin-top:6px;line-height:1.6">The client may read identity information from local credentials and run the official <code>agy</code> CLI to check quota. Binding a family email excludes usage identified as belonging to other accounts. <strong>Chats, code, file paths and Google credentials stay off the board.</strong> Preview a sync with <code>agy-family sync --dry-run</code>.</div></div>';
  }
  document.getElementById('copyUpgradeCmdBtn')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(upgradeCmd);
      showToast(lang === 'zh' ? '已复制升级命令' : 'Upgrade command copied');
    } catch {}
  });
}

let hasLoadedBoard = false;
let boardReqSeq = 0;
let detailReqSeq = 0;
let topProgressDoneTimer = null;
let fetchDimTimer = null;

function setTopProgress(loading) {
  const bar = document.getElementById('topProgress');
  if (!bar) return;
  if (topProgressDoneTimer) {
    clearTimeout(topProgressDoneTimer);
    topProgressDoneTimer = null;
  }
  if (loading) {
    bar.classList.remove('finishing');
    bar.classList.add('active');
  } else {
    bar.classList.add('finishing');
    topProgressDoneTimer = setTimeout(() => {
      bar.classList.remove('active', 'finishing');
    }, 220);
  }
}

function buildBoardQueryParams(includeSource) {
  const qs = new URLSearchParams({ period });
  if (period === 'custom' && customFrom) {
    qs.set('from', customFrom);
    qs.set('to', customTo || customFrom);
  }
  if (includeSource && sourceFilter !== 'all') qs.set('source', sourceFilter);
  return qs;
}

function clearTabLoadingSpinners() {
  document.querySelectorAll('.seg-group button.is-tab-loading, .range-trigger.is-tab-loading').forEach((b) => {
    b.classList.remove('is-tab-loading');
  });
}

async function withBtnLoading(btn, fn) {
  if (!btn) return fn();
  if (btn.classList.contains('btn-loading')) return;
  btn.classList.add('btn-loading');
  btn.setAttribute('aria-busy', 'true');
  const prevDisabled = btn.disabled;
  btn.disabled = true;
  try {
    return await fn();
  } finally {
    btn.classList.remove('btn-loading');
    btn.removeAttribute('aria-busy');
    btn.disabled = prevDisabled || btn.dataset.seatFull === '1';
  }
}

function triggerReveal(el) {
  if (!el) return;
  el.classList.remove('agf-reveal');
  void el.offsetWidth;
  el.classList.add('agf-reveal');
}

function renderInitialSkeleton() {
  const hero = document.getElementById('heroTotalUsd');
  if (hero) hero.innerHTML = '<span class="skel" style="width:140px;height:26px"></span>';
  const heroSub = document.getElementById('heroCapContext');
  if (heroSub) heroSub.innerHTML = '<span class="skel" style="width:128px;height:12px"></span>';
  const qMain = document.getElementById('kpiQuotaMain');
  if (qMain) qMain.innerHTML = '<span class="skel" style="width:88px;height:22px;border-radius:999px"></span>';
  const qSub = document.getElementById('kpiQuotaSub');
  if (qSub) qSub.innerHTML = '<span class="skel" style="width:116px;height:12px"></span>';
  const cVal = document.getElementById('kpiCacheVal');
  if (cVal) cVal.innerHTML = '<span class="skel" style="width:78px;height:26px"></span>';
  const cSub = document.getElementById('kpiCacheSub');
  if (cSub) cSub.innerHTML = '<span class="skel" style="width:108px;height:12px"></span>';
  const mBody = document.getElementById('kpiMasterBody');
  if (mBody) mBody.innerHTML = '<div style="display:flex;flex-direction:column;gap:6px;margin-top:4px"><span class="skel" style="width:100%;height:12px"></span><span class="skel" style="width:82%;height:12px"></span></div>';
  const mSub = document.getElementById('kpiMasterSub');
  if (mSub) mSub.innerHTML = '<span class="skel" style="width:98px;height:12px"></span>';

  const tbody = document.getElementById('memberRows');
  if (tbody) {
    tbody.innerHTML = [0, 1].map(() =>
      '<tr>' +
        '<td><div class="member-cell"><span class="skel" style="width:8px;height:8px;border-radius:50%"></span><div><div class="skel" style="width:110px;height:13px;margin-bottom:6px"></div><div class="skel" style="width:74px;height:10px"></div></div></div></td>' +
        '<td><div class="meter-box"><div class="skel" style="width:100%;height:10px;margin-bottom:6px"></div><div class="skel" style="width:100%;height:5px;border-radius:999px"></div></div></td>' +
        '<td class="c"><div class="skel" style="display:block;margin:0 auto 5px;width:46px;height:14px"></div><div class="skel" style="display:block;margin:0 auto;width:64px;height:10px"></div></td>' +
        '<td class="c"><div class="skel" style="display:block;margin:0 auto 5px;width:60px;height:14px"></div><div class="skel" style="display:block;margin:0 auto;width:76px;height:10px"></div></td>' +
        '<td class="c"><div class="skel" style="display:block;margin:0 auto 5px;width:120px;height:13px"></div><div class="skel" style="display:block;margin:0 auto;width:54px;height:10px"></div></td>' +
      '</tr>'
    ).join('');
  }
  const ml = document.getElementById('modelList');
  if (ml) {
    ml.innerHTML = [86, 48].map((w) =>
      '<div class="model-row">' +
        '<div class="model-top"><span class="skel" style="width:124px;height:12px"></span><span class="skel" style="width:74px;height:12px"></span></div>' +
        '<div class="model-bar-bg"><span class="skel" style="width:' + w + '%;height:5px;display:block"></span></div>' +
      '</div>'
    ).join('');
  }
}

let boardInFlight = false;
let boardAbortCtrl = null;
let boardAuthGated = false;
let lastBoardEtag = '';
let lastBoardQueryKey = '';
let consecutiveBoardErrors = 0;
let lastExpandedDetailFp = '';

function computeMemberDetailFp(d, memberId) {
  if (!d || !memberId || !Array.isArray(d.members)) return '';
  const m = d.members.find((x) => x.id === memberId);
  if (!m) return '';
  return [
    d.period || '',
    d.window?.fromDate || '',
    d.window?.toDate || '',
    m.lastSeenAt || 0,
    m.usedTokens || 0,
    m.steps || 0,
    m.usedUsd || 0,
    m.integrityFlags7d || 0,
    m.updateDeviceCount || 0,
    JSON.stringify(m.lock || null),
    JSON.stringify([m.subscriptionUsage?.gemini?.budget, m.subscriptionUsage?.thirdParty?.budget]),
    m.quotaUsedPct || 0,
  ].join('|');
}

async function fetchBoard(opts) {
  const triggerBtn = opts && opts.triggerBtn ? opts.triggerBtn : null;
  const silent = Boolean(opts && opts.silent);
  if (silent && (boardInFlight || boardAuthGated)) return;
  if (!silent && boardAbortCtrl) {
    try { boardAbortCtrl.abort(); } catch {}
  }
  if (autoRefreshTimer) {
    clearTimeout(autoRefreshTimer);
    autoRefreshTimer = null;
  }

  const seq = ++boardReqSeq;
  const rfBtn = document.getElementById('refreshBtn');
  const dot = document.getElementById('syncDot');
  const shell = document.getElementById('app');
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timedOut = false;
  const timeoutId = ctrl ? setTimeout(() => { timedOut = true; try { ctrl.abort(); } catch {} }, 15000) : null;
  boardInFlight = true;
  boardAbortCtrl = ctrl;
  if (dot) dot.classList.add('fetching');

  if (!silent) {
    if (rfBtn) rfBtn.classList.add('spinning');
    setTopProgress(true);
    clearTabLoadingSpinners();
    if (triggerBtn) triggerBtn.classList.add('is-tab-loading');
    if (!hasLoadedBoard) {
      renderInitialSkeleton();
    } else if (shell) {
      if (fetchDimTimer) clearTimeout(fetchDimTimer);
      fetchDimTimer = setTimeout(() => {
        if (seq === boardReqSeq) shell.classList.add('is-fetching');
      }, 80);
    }
  }

  const qs = buildBoardQueryParams(true);
  const qsStr = qs.toString();
  const reqHeaders = viewHeaders();
  if (silent && hasLoadedBoard && lastBoardEtag && lastBoardQueryKey === qsStr) {
    reqHeaders['If-None-Match'] = lastBoardEtag;
  }
  try {
    const res = await fetch('/api/board?' + qsStr, {
      headers: reqHeaders,
      redirect: 'error',
      credentials: 'same-origin',
      cache: 'no-store',
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    if (seq !== boardReqSeq) return;
    if (res.status === 304 && hasLoadedBoard) {
      consecutiveBoardErrors = 0;
      boardAuthGated = false;
      lastBoardFetchedAt = Date.now();
      if (dot) {
        dot.classList.remove('error');
        dot.title = '';
      }
      const updEl = document.getElementById('updatedLine');
      if (updEl) {
        updEl.textContent = fmtBoardClock(Date.now());
      }
      return;
    }
    if (res.status === 401 || res.status === 429) {
      boardAuthGated = true;
      const errJson = await res.json().catch(() => ({}));
      const authMode = errJson.authMode || 'view-key';
      if (authMode === 'cli-only') {
        const lockSvg = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" style="color:var(--primary);margin-bottom:8px"><rect x="4" y="11" width="16" height="10" rx="2.5" stroke="currentColor" stroke-width="1.7"/><path d="M8 11V7.5a4 4 0 0 1 8 0V11" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>';
        document.getElementById('app').innerHTML =
          '<div class="gate">' + lockSvg +
            '<h2 style="font-size:17px;font-weight:600;margin:0">' + esc(lang === 'zh' ? '仅限家庭组成员访问' : 'Members-only family board') + '</h2>' +
            '<p style="color:var(--body);font-size:12.5px;line-height:1.6;margin:8px 0 14px">' +
              esc(lang === 'zh'
                ? '该看板已启用 CLI 零密码鉴权，无需输入密码。请在已加入家庭组的电脑终端执行：'
                : 'This board uses passwordless CLI authentication. Run the command below on any enrolled device:') +
            '</p>' +
            '<div style="display:flex;align-items:center;gap:8px;margin-bottom:14px">' +
              '<div class="code-block mono" style="flex:1;margin:0;text-align:left">agy-family open</div>' +
              '<button type="button" class="btn btn-primary" id="copyOpenCmdBtn" style="flex-shrink:0">' + esc(lang === 'zh' ? '复制' : 'Copy') + '</button>' +
            '</div>' +
            '<div style="font-size:11.5px;color:var(--muted);margin-bottom:14px">' +
              esc(lang === 'zh'
                ? '或手机临时访问：在电脑运行 agy-family open --link 生成一次性链接。'
                : 'On mobile? Run "agy-family open --link" on desktop for a 5-minute single-use link.') +
            '</div>' +
            '<details class="adv-details" style="text-align:left"><summary>' + esc(lang === 'zh' ? '管理员应急密钥解锁' : 'Manager emergency key unlock') + '</summary>' +
              '<div class="adv-details-body">' +
                '<div class="field"><input id="gateAdminKey" type="password" class="mono" placeholder="adm_..." /></div>' +
                '<button type="button" class="btn btn-sm btn-primary" id="gateAdminUnlockBtn">' + esc(lang === 'zh' ? '验证并进入' : 'Unlock') + '</button>' +
                '<div id="gateAdminErr" class="msg-line" style="color:var(--danger)"></div>' +
              '</div>' +
            '</details>' +
          '</div>';
        document.getElementById('copyOpenCmdBtn')?.addEventListener('click', async () => {
          try {
            await copyText('agy-family open');
            showToast(lang === 'zh' ? '已复制 agy-family open' : 'Copied agy-family open');
          } catch {}
        });
        document.getElementById('gateAdminUnlockBtn')?.addEventListener('click', async () => {
          const btn = document.getElementById('gateAdminUnlockBtn');
          const keyVal = (document.getElementById('gateAdminKey')?.value || '').trim();
          const errEl = document.getElementById('gateAdminErr');
          if (errEl) errEl.textContent = '';
          if (!keyVal) return;
          await withBtnLoading(btn, async () => {
            const r = await fetch('/api/auth/admin-session', {
              method: 'POST',
              credentials: 'same-origin',
              redirect: 'error',
              headers: { 'Content-Type': 'application/json', 'X-Admin-Key': keyVal, 'X-Requested-With': 'agy-family' },
              body: '{}',
            });
            const j = await r.json().catch(() => ({}));
            if (!r.ok) {
              if (errEl) errEl.textContent = j.error || 'Invalid admin key';
              return;
            }
            location.reload();
          });
        });
        document.getElementById('gateAdminKey')?.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') document.getElementById('gateAdminUnlockBtn')?.click();
        });
        return;
      }

      document.getElementById('app').innerHTML =
        '<div class="gate"><h2 style="font-size:16px;font-weight:600">' + esc(lang === 'zh' ? '需要家庭组查看密码' : 'Family group view key required') +
        '</h2><p style="color:var(--body);font-size:12.5px;margin:8px 0 14px">' +
        esc(res.status === 429 ? (errJson.error || 'Too many attempts, please retry shortly.') : (lang === 'zh' ? '该家庭组看板已开启查看密码保护。' : 'This board is protected by a shared view key.')) +
        '</p><div class="field"><input id="vk" type="password" class="mono" placeholder="View Key" /></div>' +
        '<button class="btn btn-primary" id="vkSubmit">' + esc(lang === 'zh' ? '进入看板' : 'Continue') + '</button></div>';
      document.getElementById('vkSubmit').addEventListener('click', () => {
        const v = document.getElementById('vk').value.trim();
        localStorage.setItem('agf_view_key', v);
        location.reload();
      });
      return;
    }
    if (!res.ok) {
      throw new Error('HTTP ' + res.status);
    }
    const data = await res.json();
    if (seq !== boardReqSeq) return;
    consecutiveBoardErrors = 0;
    boardAuthGated = false;
    lastBoardEtag = res.headers.get('etag') || '';
    lastBoardQueryKey = qsStr;
    if (dot) {
      dot.classList.remove('error');
      dot.title = '';
    }
    if (data.viewer) {
      isAdminSession = Boolean(data.viewer.isAdmin);
      if (data.viewer.memberId && !myMemberId) {
        myMemberId = data.viewer.memberId;
      }
    }
    const isTabOrManual = !silent && hasLoadedBoard;
    hasLoadedBoard = true;
    lastBoardFetchedAt = Date.now();
    lastBoardData = data;
    renderBoard(data, { silent });
    updateOpenQuotaPanel(data);
    if (isTabOrManual) {
      triggerReveal(document.getElementById('memberRows'));
      triggerReveal(document.getElementById('modelList'));
    }
    if (expandedMemberId) {
      const nextFp = computeMemberDetailFp(data, expandedMemberId);
      if (!silent || !lastExpandedDetailFp || nextFp !== lastExpandedDetailFp) {
        lastExpandedDetailFp = nextFp;
        loadMemberDetail(expandedMemberId, { silent });
      }
    } else {
      lastExpandedDetailFp = '';
    }
    if (!releaseCheckDone) {
      releaseCheckDone = true;
      fetchLatestReleaseInfo();
    }
  } catch (err) {
    if (seq === boardReqSeq && (timedOut || err?.name !== 'AbortError')) {
      consecutiveBoardErrors += 1;
      if (dot) {
        dot.classList.add('error');
        dot.title = lang === 'zh'
          ? '刷新失败（' + (timedOut ? '请求超时' : (err?.message || '网络异常')) + '），将自动重试'
          : 'Refresh failed (' + (timedOut ? 'timeout' : (err?.message || 'network error')) + '), retrying automatically';
      }
    }
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (seq === boardReqSeq) {
      boardInFlight = false;
      if (boardAbortCtrl === ctrl) boardAbortCtrl = null;
      if (dot) dot.classList.remove('fetching');
      if (!silent) {
        if (fetchDimTimer) {
          clearTimeout(fetchDimTimer);
          fetchDimTimer = null;
        }
        if (shell) shell.classList.remove('is-fetching');
        clearTabLoadingSpinners();
        setTopProgress(false);
        if (rfBtn) setTimeout(() => rfBtn.classList.remove('spinning'), 220);
      }
      if (!boardAuthGated) scheduleAutoRefresh();
    }
  }
}
`;
}
