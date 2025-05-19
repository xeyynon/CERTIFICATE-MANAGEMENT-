// Phase 2, P1: who may call which private route (MD/sessions/phase2/CONTRACT.md "Permissions").
// One table, checked by the auth guard on the route pattern Express itself matches (SEC-14).
// test/auth-permissions.test.ts lists every mounted private route and fails when one has no entry here.
import express, { type RequestHandler } from 'express';
import { HttpError, type AuthContext, type MemberRole } from '../../contracts.js';

/**
 * - `signedIn`: any signed-in user, with or without an organisation or role (profile, switch, accept an invite).
 * - `member`: every role (owner, issuer, approver).
 * - `maker`: owner and issuer (create, edit, submit, issue, revoke, resend).
 * - `checker`: owner and approver (approve, return, reject; the run's creator is refused in the route).
 * - `owner`: owner only (organisation profile and policy, members, invites, API keys, webhooks).
 */
export type Audience = 'signedIn' | 'member' | 'maker' | 'checker' | 'owner';
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export const AUDIENCE_ROLES: Record<Exclude<Audience, 'signedIn'>, readonly MemberRole[]> = {
  member: ['owner', 'issuer', 'approver'],
  maker: ['owner', 'issuer'],
  checker: ['owner', 'approver'],
  owner: ['owner'],
};

/** Paths are relative to `/api`, written exactly as the module declares them. */
export const PERMISSIONS: ReadonlyArray<readonly [Method, string, Audience]> = [
  // auth
  ['GET', '/me', 'signedIn'],
  ['POST', '/organisations', 'signedIn'],
  ['POST', '/organisations/:id/activate', 'signedIn'],
  ['PATCH', '/organisation', 'owner'],
  // team (P1)
  ['PATCH', '/organisation/policy', 'owner'],
  ['GET', '/members', 'owner'],
  ['PATCH', '/members/:userId', 'owner'],
  ['DELETE', '/members/:userId', 'owner'],
  ['GET', '/invites', 'owner'],
  ['POST', '/invites', 'owner'],
  ['DELETE', '/invites/:id', 'owner'],
  ['POST', '/invites/accept', 'signedIn'],
  ['POST', '/batches/:id/submit', 'maker'],
  ['POST', '/batches/:id/approve', 'checker'],
  ['POST', '/batches/:id/return', 'checker'],
  ['POST', '/batches/:id/reject', 'checker'],
  ['GET', '/batches/:id/approvals', 'member'],
  // batches (events, runs; P3 adds rules, presets and overrides)
  ['GET', '/events', 'member'],
  ['GET', '/events/:id', 'member'],
  ['POST', '/events', 'maker'],
  ['PATCH', '/events/:id', 'maker'],
  ['GET', '/events/:id/rules', 'member'],
  ['PUT', '/events/:id/rules', 'maker'],
  ['GET', '/events/:id/rules/versions', 'member'],
  ['GET', '/presets', 'member'],
  ['GET', '/batches', 'member'],
  ['POST', '/batches', 'maker'],
  ['GET', '/batches/:id', 'member'],
  ['PATCH', '/batches/:id', 'maker'],
  ['DELETE', '/batches/:id', 'maker'],
  ['GET', '/batches/:id/recipients', 'member'],
  ['POST', '/batches/:id/recipients/:recipientId/override', 'maker'],
  // templates
  ['GET', '/templates', 'member'],
  ['POST', '/templates', 'maker'],
  ['GET', '/templates/:id', 'member'],
  ['PUT', '/templates/:id/layout', 'maker'],
  ['POST', '/templates/:id/copy', 'maker'],
  ['GET', '/template-versions/:id/background', 'member'],
  // Renders a sample PDF and stores nothing: approvers may look at what they approve.
  ['POST', '/template-versions/:id/preview', 'member'],
  // issuance
  ['POST', '/batches/:id/issue', 'maker'],
  ['GET', '/batches/:id/progress', 'member'],
  // Phase 3 (S4): experimental NAD export of a run, makers only (lead, integration).
  ['GET', '/batches/:id/export/nad', 'maker'],
  ['GET', '/certificates', 'member'],
  ['GET', '/certificates/:id', 'member'],
  ['POST', '/certificates/:id/revoke', 'maker'],
  // delivery
  ['POST', '/certificates/:id/resend', 'maker'],
  ['GET', '/batches/:id/deliveries', 'member'],
  // partners (P2): owner only, their GETs included
  ['GET', '/api-keys', 'owner'],
  ['POST', '/api-keys', 'owner'],
  ['DELETE', '/api-keys/:id', 'owner'],
  ['GET', '/webhooks', 'owner'],
  ['POST', '/webhooks', 'owner'],
  ['PATCH', '/webhooks/:id', 'owner'],
  ['DELETE', '/webhooks/:id', 'owner'],
  ['POST', '/webhooks/:id/test', 'owner'],
  ['GET', '/webhooks/:id/deliveries', 'owner'],
  ['POST', '/webhook-deliveries/:id/redeliver', 'owner'],
  // branding (Phase 3, S3): everyone sees it in Settings; only owners change it
  ['GET', '/organisation/branding', 'member'],
  ['PATCH', '/organisation/branding', 'owner'],
  ['POST', '/organisation/logo', 'owner'],
];

/** Unlisted routes (none are mounted; the test proves it): owner and issuer, for every method. */
export const DEFAULT_AUDIENCE: Audience = 'maker';

function allows(audience: Audience, auth: AuthContext): boolean {
  // No organisation yet: nothing tenant-scoped is reachable anyway; the route answers 403 NO_ORGANISATION.
  if (audience === 'signedIn' || auth.tenantId === null || auth.memberRole === null) return true;
  return AUDIENCE_ROLES[audience].includes(auth.memberRole);
}

function check(audience: Audience, leave: 'router' | undefined): RequestHandler {
  return (_req, res, next) => {
    const auth = res.locals.auth as AuthContext;
    if (allows(audience, auth)) return next(leave);
    next(new HttpError(403, 'FORBIDDEN', { role: auth.memberRole, allowed: AUDIENCE_ROLES[audience as Exclude<Audience, 'signedIn'>] }));
  };
}

/**
 * Express's own matcher (same default options as every module router: case-insensitive, optional trailing
 * slash), so a path that reaches a route always meets that route's entry. The first match wins and leaves.
 */
export function permissionRouter(): express.Router {
  const r = express.Router();
  for (const [method, path, audience] of PERMISSIONS) {
    r[method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete'](path, check(audience, 'router'));
  }
  r.use(check(DEFAULT_AUDIENCE, undefined));
  return r;
}
