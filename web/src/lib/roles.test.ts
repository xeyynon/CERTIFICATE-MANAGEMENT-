import { describe, expect, it } from 'vitest';
import { approverShortfall, can, lastOwnerGate, roleWord } from './roles';

describe('can', () => {
  it('lets only owners manage members, the approval rule, developer settings, the profile and branding', () => {
    for (const a of ['members', 'policy', 'developers', 'profile', 'branding'] as const) {
      expect(can('owner', a).ok).toBe(true);
      expect(can('issuer', a).ok).toBe(false);
      expect(can('approver', a).ok).toBe(false);
    }
  });
  it('lets owners and issuers issue, and owners and approvers approve', () => {
    expect([can('owner', 'issue').ok, can('issuer', 'issue').ok, can('approver', 'issue').ok]).toEqual([true, true, false]);
    expect([can('owner', 'approve').ok, can('issuer', 'approve').ok, can('approver', 'approve').ok]).toEqual([true, false, true]);
  });
  it('always gives the reason when something is not allowed', () => {
    expect(can('issuer', 'members')).toEqual({ ok: false, reason: 'Only owners can manage members' });
    expect(can(null, 'issue')).toMatchObject({ ok: false, reason: expect.stringMatching(/not a member/) });
  });
});

describe('lastOwnerGate', () => {
  const team = [
    { userId: 'a', role: 'owner' as const },
    { userId: 'b', role: 'issuer' as const },
  ];
  it('stops the only owner from being demoted or removed, with the way out', () => {
    expect(lastOwnerGate(team, 'a')).toEqual({ ok: false, reason: 'The only owner. Make someone else an owner first.' });
  });
  it('allows it once there is a second owner, and never blocks other roles', () => {
    expect(lastOwnerGate([...team, { userId: 'c', role: 'owner' }], 'a').ok).toBe(true);
    expect(lastOwnerGate(team, 'b').ok).toBe(true);
  });
});

describe('approverShortfall', () => {
  const m = (role: 'owner' | 'issuer' | 'approver', i: number) => ({ userId: String(i), role });
  it('says nothing when no approval is needed or enough people can approve', () => {
    expect(approverShortfall([m('owner', 1)], 0)).toBeNull();
    expect(approverShortfall([m('owner', 1), m('approver', 2), m('issuer', 3)], 1)).toBeNull();
  });
  it('warns when runs would wait for good', () => {
    expect(approverShortfall([m('owner', 1), m('issuer', 2)], 2)).toMatch(/^Only 1 person can approve, and each run needs 2/);
  });
  it('warns that the creator never counts when the approvers only just suffice', () => {
    expect(approverShortfall([m('owner', 1), m('issuer', 2)], 1)).toMatch(/no one approves their own run/);
  });
});

describe('roleWord', () => {
  it('names known roles and shows an unknown one as it came', () => {
    expect(roleWord('approver')).toBe('Approver');
    expect(roleWord('auditor')).toBe('auditor');
    expect(roleWord(null)).toBe('—');
  });
});
