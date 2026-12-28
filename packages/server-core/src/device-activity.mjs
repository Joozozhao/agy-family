// Client observations describe a previous check. Neither contact nor a policy
// receipt establishes that a hook is currently running or that a turn was blocked.
import { signalTime, syncTrigger } from '../../core/src/device-activity.mjs';

export function deviceDiagnostics(row) {
  return {
    trigger: syncTrigger(row?.sync_trigger),
    collectedAt: row?.scan_at || null,
    uploadedAt: row?.uploaded_at || null,
    preInvocationAt: row?.pre_invocation_at || null,
    policyReceivedAt: row?.policy_received_at || null,
    quotaAt: row?.quota_at || null,
  };
}

// Keep a scan's trigger and receipt together. A late retry must not replace
// evidence from a newer scan. Individual hook timestamps advance independently.
export function coverageWrite({ memberId, deviceId, through, now, body, accountStatus, quota }) {
  const recorded = accountStatus !== 'mismatch' && !body.incompleteSync;
  const diag = recorded ? body.diagnostics : null;
  // Normalization may fall back to the server clock. Only display an actual
  // timestamp the device supplied for a verified, non-manual observation.
  const reading = body.subscriptionQuota;
  const observedAt = reading?.observedAt ?? reading?.updatedAt;
  const quotaAt = recorded && quota?.verified && reading?.source !== 'manual' && observedAt === quota.observedAt
    ? signalTime(observedAt, now) : null;
  return {
    sql: `INSERT INTO device_sync_coverage
        (member_id, device_id, through_at, scan_at, uploaded_at, sync_trigger, pre_invocation_at, policy_received_at, quota_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(member_id, device_id) DO UPDATE SET
        through_at = MAX(through_at, excluded.through_at),
        scan_at = CASE WHEN excluded.scan_at > COALESCE(scan_at, 0) THEN excluded.scan_at ELSE scan_at END,
        uploaded_at = CASE WHEN excluded.scan_at > COALESCE(scan_at, 0) THEN excluded.uploaded_at ELSE uploaded_at END,
        sync_trigger = CASE WHEN excluded.scan_at > COALESCE(scan_at, 0) THEN excluded.sync_trigger ELSE sync_trigger END,
        pre_invocation_at = NULLIF(MAX(COALESCE(pre_invocation_at, 0), COALESCE(excluded.pre_invocation_at, 0)), 0),
        policy_received_at = NULLIF(MAX(COALESCE(policy_received_at, 0), COALESCE(excluded.policy_received_at, 0)), 0),
        quota_at = NULLIF(MAX(COALESCE(quota_at, 0), COALESCE(excluded.quota_at, 0)), 0)`,
    params: [
      memberId, deviceId, through, recorded ? through : null, recorded ? now : null,
      syncTrigger(diag?.trigger),
      signalTime(diag?.preInvocationAt, through), signalTime(diag?.policyReceivedAt, through),
      quotaAt,
    ],
  };
}
