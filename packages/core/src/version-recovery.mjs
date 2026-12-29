// Only a dotted release number may be interpolated into recovery instructions.
export function safeVersion(value) {
  return typeof value === 'string' && /^v?\d+\.\d+\.\d+$/i.test(value) && value.length <= 24
    ? value.replace(/^v/i, '') : '';
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/i;

export function normalizeSemver(raw) {
  const m = String(raw || '').trim().match(SEMVER_RE);
  if (!m) return '';
  return `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}`;
}

export function compareSemver(a, b) {
  const na = normalizeSemver(a);
  const nb = normalizeSemver(b);
  if (!na || !nb) return 0;
  const pa = na.split('.').map(Number);
  const pb = nb.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

export function manualRecoveryGuide(rawMinimum) {
  const minimum = safeVersion(rawMinimum);
  return '同步因版本要求暂停。' + (minimum ? '家庭最低版本 v' + minimum + '。' : '') +
    '请在目标设备运行 agy-family --version 核对版本，确认后运行 agy-family update。再次检查版本，然后运行 agy-family sync 验证恢复。';
}
