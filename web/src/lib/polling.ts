// Batch progress polling rules (cost.md COST-18: poll only when someone is looking and work is running).

export type BatchStatus = 'READY' | 'PENDING_APPROVAL' | 'APPROVED' | 'RETURNED' | 'REJECTED' | 'ISSUING' | 'ISSUED' | 'FAILED';
/** `ineligible` (Phase 2): people who don't meet the event's rules and were not overridden; never issued. */
export type Progress = { status: BatchStatus; total: number; issued: number; withheld: number; failed: number; ineligible?: number };

export const POLL_MS = 3000;

/** Poll only while the batch is issuing and the tab is visible. */
export function shouldPoll(status: BatchStatus | null, tabVisible: boolean): boolean {
  return status === 'ISSUING' && tabVisible;
}

/** Done = issued + withheld + failed + ineligible, never more than total (a late count must not read 101 of 100). */
export function doneCount(p: Progress): number {
  return Math.min(p.total, p.issued + p.withheld + p.failed + (p.ineligible ?? 0));
}

/** The people a run will issue to: everyone except the ineligible ones that were not overridden. */
export const toIssue = (p: Progress) => Math.max(0, p.total - (p.ineligible ?? 0));

/** "40 of 120 issued", plus failed/withheld/not eligible only when there are any. */
export function progressText(p: Progress): string {
  const parts = [`${p.issued} of ${toIssue(p)} issued`];
  if (p.failed > 0) parts.push(`${p.failed} failed`);
  if (p.withheld > 0) parts.push(`${p.withheld} withheld`);
  if ((p.ineligible ?? 0) > 0) parts.push(`${p.ineligible} not eligible`);
  return parts.join(' · ');
}
