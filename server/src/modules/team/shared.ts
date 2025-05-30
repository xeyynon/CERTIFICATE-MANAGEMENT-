// P1 helpers shared by the team routes.
import { z } from 'zod';
import { HttpError } from '../../contracts.js';
import type { Tx } from '../../db/tenant.js';

/** 400 BAD_REQUEST with the failing paths and codes (never the values). */
export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new HttpError(400, 'BAD_REQUEST', { issues: r.error.issues.map((i) => ({ path: i.path.join('.'), code: i.code })) });
  return r.data;
}

/** Append-only audit row in the caller's transaction. `detail` holds ids, roles and decisions only. */
export async function audit(tx: Tx, tenantId: string, actor: string, action: string, subjectType: string, subjectId: string, detail: Record<string, unknown> = {}): Promise<void> {
  await tx.client.query(
    'INSERT INTO audit_log (tenant_id, actor, action, subject_type, subject_id, detail) VALUES ($1, $2, $3, $4, $5, $6)',
    [tenantId, actor, action, subjectType, subjectId, JSON.stringify(detail)],
  );
}
