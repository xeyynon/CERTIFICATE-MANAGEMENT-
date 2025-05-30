// P1: the invitation e-mail (queue team.send-invite). Uses delivery's SMTP settings and transport (import only).
import { z } from 'zod';
import type { MemberRole, ModuleContext } from '../../contracts.js';
import { withTenant } from '../../db/tenant.js';
import { log, logError } from '../../log.js';
import { hashHolderToken, newHolderToken } from '../../tokens.js';
import { formatIssuedOn } from '../credentials/dates.js';
import { loadDeliveryConfig, type DeliveryConfig } from '../delivery/config.js';
import { createMailTransport, type MailTransport } from '../delivery/send.js';

export type InviteDeps = { config: DeliveryConfig; transport: MailTransport };

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
/** Control characters and line separators become one space: safe in a header and on one line. */
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();

const ROLE_WORDS: Record<MemberRole, string> = { owner: 'an owner', issuer: 'an issuer', approver: 'an approver' };

export type InviteEmailInput = {
  baseUrl: string; // PUBLIC_BASE_URL without a trailing slash
  token: string;
  organisationName: string;
  inviterName: string | null;
  role: MemberRole;
  email: string;
  expiresAt: Date;
};

/** The link carries the token in the fragment, so it never reaches a server log or a Referer header. */
export function buildInviteEmail(i: InviteEmailInput): { subject: string; text: string; html: string; link: string } {
  const link = `${i.baseUrl}/join#t=${i.token}`;
  const org = oneLine(i.organisationName);
  const inviter = i.inviterName ? oneLine(i.inviterName) : '';
  const until = formatIssuedOn(i.expiresAt.toISOString().slice(0, 10)) ?? i.expiresAt.toISOString().slice(0, 10);
  const lead = `${inviter ? `${inviter} invited you` : 'You are invited'} to join ${org} as ${ROLE_WORDS[i.role]}.`;
  const rule = `Sign in or create an account with ${i.email} first. The invitation works only for that address, once, until ${until}.`;
  const ignore = 'If you did not expect this invitation, you can ignore this e-mail.';
  const e = escapeHtml;
  return {
    subject: `Invitation to join ${org}`,
    link,
    text: [lead, '', `Accept the invitation: ${link}`, '', rule, '', ignore].join('\n'),
    html: [`<p>${e(lead)}</p>`, `<p><a href="${e(link)}">Accept the invitation</a></p>`, `<p>${e(rule)}</p>`, `<p>${e(ignore)}</p>`].join('\n'),
  };
}

const Job = z.object({ tenantId: z.uuid(), inviteId: z.uuid() });

type Row = { email: string; role: MemberRole; expires_at: Date; org_name: string; inviter_name: string | null };

/**
 * Sends one invitation. Idempotent: an invitation already sent, accepted, cancelled or expired is skipped.
 * The token is made here and only its hash is stored, in the same transaction as the send: a failed send
 * rolls back and pg-boss retries with a fresh token.
 */
export async function sendInviteEmail(deps: InviteDeps, data: unknown, ctx: ModuleContext): Promise<void> {
  const { tenantId, inviteId } = Job.parse(data);
  // shortcut: the row lock is held while SMTP answers (≤ 30 s socket timeout); fine for a handful of invites,
  // split into claim/send/confirm transactions as delivery does if invitations ever go out in bulk.
  const sent = await withTenant(ctx.pool, tenantId, async (tx) => {
    const r = await tx.client.query<Row>(
      `SELECT i.email, i.role, i.expires_at, t.name AS org_name, u.name AS inviter_name
         FROM invites i JOIN tenants t ON t.id = i.tenant_id LEFT JOIN "user" u ON u.id = i.invited_by
        WHERE i.id = $1 AND i.sent_at IS NULL AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
          FOR UPDATE OF i`,
      [inviteId],
    );
    const row = r.rows[0];
    if (!row) return false;
    // Same generator and hash as the holder link: 256 random bits, SHA-256 stored.
    const token = newHolderToken();
    await tx.client.query('UPDATE invites SET token_hash = $2, sent_at = now() WHERE id = $1', [inviteId, hashHolderToken(token)]);
    const mail = buildInviteEmail({
      baseUrl: deps.config.PUBLIC_BASE_URL,
      token,
      organisationName: row.org_name,
      inviterName: row.inviter_name,
      role: row.role,
      email: row.email,
      expiresAt: row.expires_at,
    });
    try {
      await deps.transport.sendMail({
        from: deps.config.MAIL_FROM,
        to: row.email,
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
        headers: { 'Auto-Submitted': 'auto-generated' },
      });
    } catch (err) {
      // pg-boss stores the thrown message in the job row; an SMTP message can name the address, so it is replaced.
      logError('invite e-mail attempt failed, will retry', err, { inviteId });
      throw new Error('INVITE_SEND_FAILED');
    }
    return true;
  });
  if (sent) log('info', 'invite e-mail sent', { inviteId });
}

// Settings are read on the first invitation, so web and verify processes need no SMTP settings.
let defaultDeps: InviteDeps | undefined;
export function inviteWorkerDeps(): InviteDeps {
  if (!defaultDeps) {
    const config = loadDeliveryConfig();
    defaultDeps = { config, transport: createMailTransport(config) };
  }
  return defaultDeps;
}
