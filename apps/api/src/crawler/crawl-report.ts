import { sql } from 'kysely';
import type { ClaimedJob } from '../jobs/jobs.repository.js';
import type { SettlementResult } from '../platforms/index.js';

export const cancelledFetch = {
  status: 'cancelled', finished_at: sql<Date>`now()`, claimed_by: null, claim_token: null, lease_until: null,
} as const;

export function crawlClaim(job: ClaimedJob, live = true) {
  return sql<boolean>`id = ${job.id} and status = 'running' and claimed_by = ${job.claimed_by}
    and attempts = ${job.attempts} and claim_token = ${String(job.row.claim_token)}
    ${live ? sql`and lease_until > clock_timestamp()` : sql``}`;
}

export function settlementReport(outcomes: Iterable<SettlementResult>, listStatus = 'succeeded') {
  const report = {
    listStatus, verified: 0, estimated: 0, failed: 0, skipped: 0, retryable: 0,
    reasons: {} as Record<string, number>, issues: [] as Array<{ externalId: string; reason: string }>,
    terminalReasons: {} as Record<string, number>,
    terminalEstimated: 0,
  };
  for (const outcome of outcomes) {
    const estimated = outcome.status === 'estimated' || outcome.estimated === true;
    if (estimated) report.estimated++;
    if (outcome.status !== 'estimated' && !(outcome.status === 'verified' && estimated)) report[outcome.status]++;
    if (outcome.retryable) report.retryable++;
    if (outcome.reason) {
      report.reasons[outcome.reason] = (report.reasons[outcome.reason] ?? 0) + 1;
      if (report.issues.length < 20 && !['not_selected', 'out_of_stock', 'recently_verified'].includes(outcome.reason)) {
        report.issues.push({ externalId: outcome.externalId, reason: outcome.reason });
      }
    }
  }
  return report;
}

export function settlementError(report: ReturnType<typeof settlementReport>): string | null {
  return report.failed ? `settlement ${report.retryable ? 'network ' : ''}failure: ${report.failed} failed; ${JSON.stringify(report.reasons)}` : null;
}
