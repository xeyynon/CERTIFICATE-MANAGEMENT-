import { describe, expect, it } from 'vitest';
import { approvalText, closingVote, currentVotes, decisionOf, decisionReasonError, runActions, type Vote } from './approvals';

const vote = (userId: string, decision: string, at = '2026-12-10T10:00:00Z', reason: string | null = null): Vote => ({ userId, name: userId, decision, reason, at });
const owner = { userId: 'o', role: 'owner' as const, policy: 1 };
const issuer = { userId: 'i', role: 'issuer' as const, policy: 1 };
const approver = { userId: 'a', role: 'approver' as const, policy: 1 };

describe('runActions', () => {
  it('offers Submit, not Issue, for a draft when the organisation needs approval', () => {
    const r = runActions({ status: 'READY' }, issuer, []);
    expect(r.submit).toEqual({ ok: true });
    expect(r.issue).toBeNull();
  });
  it('offers Issue directly for a draft when no approval is needed', () => {
    const r = runActions({ status: 'READY' }, { ...issuer, policy: 0 }, []);
    expect(r.issue).toEqual({ ok: true });
    expect(r.submit).toBeNull();
  });
  it('shows the Issue button only once a run that needed approval is approved', () => {
    expect(runActions({ status: 'PENDING_APPROVAL' }, issuer, []).issue).toBeNull();
    expect(runActions({ status: 'RETURNED' }, issuer, []).issue).toBeNull();
    expect(runActions({ status: 'REJECTED' }, issuer, []).issue).toBeNull();
    expect(runActions({ status: 'APPROVED' }, issuer, []).issue).toEqual({ ok: true });
  });
  it('lets an approver see but not use Issue, with the reason', () => {
    expect(runActions({ status: 'APPROVED' }, approver, []).issue).toMatchObject({ ok: false, reason: expect.stringMatching(/Approvers review runs/) });
  });
  it('never lets the creator approve their own run', () => {
    expect(runActions({ status: 'PENDING_APPROVAL', createdBy: 'o' }, owner, []).decide).toEqual({ ok: false, reason: 'You created this run, so someone else must approve it' });
    expect(runActions({ status: 'PENDING_APPROVAL', createdBy: 'i' }, owner, []).decide).toEqual({ ok: true });
  });
  it('allows one vote per person', () => {
    const r = runActions({ status: 'PENDING_APPROVAL', createdBy: 'i' }, approver, [vote('a', 'APPROVE')]);
    expect(r.decide).toEqual({ ok: false, reason: 'You already approved this run; each person votes once' });
  });
  it('tells an issuer why they cannot approve', () => {
    expect(runActions({ status: 'PENDING_APPROVAL', createdBy: 'o' }, issuer, []).decide).toMatchObject({ ok: false, reason: expect.stringMatching(/owners and approvers/) });
  });
  it('offers Edit and Submit again for a returned run, and nothing for a final one', () => {
    const r = runActions({ status: 'RETURNED' }, issuer, []);
    expect([r.edit, r.submit]).toEqual([{ ok: true }, { ok: true }]);
    expect(runActions({ status: 'REJECTED' }, owner, [])).toEqual({ submit: null, issue: null, decide: null, edit: null });
    expect(runActions({ status: 'ISSUED' }, owner, [])).toEqual({ submit: null, issue: null, decide: null, edit: null });
  });
  it('treats an unknown policy as none, so a draft can still be issued', () => {
    expect(runActions({ status: 'READY' }, { ...issuer, policy: undefined }, []).issue).toEqual({ ok: true });
  });
});

describe('votes', () => {
  it('counts distinct approvers against the run’s own number', () => {
    expect(approvalText([vote('a', 'APPROVE'), vote('a', 'approved'), vote('b', 'RETURN')], 2)).toBe('1 of 2 approvals');
    expect(approvalText([], 1)).toBe('0 of 1 approval');
  });
  it('reads decisions in any case or tense and refuses unknown ones', () => {
    expect([decisionOf('approve'), decisionOf('RETURNED'), decisionOf('Rejected'), decisionOf('maybe')]).toEqual(['APPROVE', 'RETURN', 'REJECT', null]);
  });
  it('takes the newest return or reject as the reason shown on the run', () => {
    const v = [vote('a', 'RETURN', '2026-12-09T10:00:00Z', 'old'), vote('b', 'APPROVE', '2026-12-11T10:00:00Z'), vote('c', 'RETURN', '2026-12-10T10:00:00Z', 'new')];
    expect(closingVote(v)?.reason).toBe('new');
    expect(closingVote([vote('a', 'APPROVE')])).toBeNull();
  });
  it('counts only the current round, so a run submitted again after a return starts afresh', () => {
    const votes = [{ ...vote('a', 'RETURN'), round: 1 }, { ...vote('b', 'APPROVE'), round: 1 }, { ...vote('c', 'APPROVE'), round: 2 }];
    expect(currentVotes({ round: 2, votes }).map((v) => v.userId)).toEqual(['c']);
    expect(closingVote(votes)?.userId).toBe('a');
  });
  it('needs a return or reject reason of 3 to 500 characters', () => {
    expect(decisionReasonError('  ok ')).toMatch(/at least 3/);
    expect(decisionReasonError('Two judges are missing')).toBeNull();
    expect(decisionReasonError('x'.repeat(501))).toMatch(/500/);
  });
});
