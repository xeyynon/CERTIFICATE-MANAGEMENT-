// Phase 3, lane S4: DigiLocker / NAD export. EXPERIMENTAL (MD/research/08-digilocker-nad.md).
// GET /api/batches/:id/export/nad          -> the run's certificates as a NAD Skill V2.1 CSV
// GET /api/batches/:id/export/nad?format=report -> per-column fill counts and why blanks are blank (no personal data)
// Who may call it: the permission table in modules/auth (owner and issuer).
import { Router } from 'express';
import { z } from 'zod';
import { HttpError, authOf, tenantOf, type AppModule, type ModuleContext } from '../../contracts.js';
import { withTenant } from '../../db/tenant.js';
import { log } from '../../log.js';
import { NAD_DIGILOCKER_MANDATORY, NAD_SKILL_COLUMNS, NAD_SKILL_TEMPLATE, buildNadSkill, toCsv, type NadSource } from './nad-skill.js';

const Params = z.object({ id: z.uuid() });
const Query = z.object({ format: z.enum(['csv', 'report']).default('csv') });

type Row = {
  org_name: string;
  event_name: string;
  starts_on: string | null;
  ends_on: string | null;
  public_id: string;
  status: NadSource['status'];
  issued_at: Date;
  full_name: string;
  email: string | null;
  external_id: string | null;
  fields: Record<string, string>;
};

function exportsRouter(ctx: ModuleContext): Router {
  const router = Router();

  router.get('/batches/:id/export/nad', async (req, res) => {
    const params = Params.safeParse(req.params);
    const query = Query.safeParse(req.query);
    if (!params.success || !query.success) throw new HttpError(400, 'BAD_REQUEST');
    const batchId = params.data.id;
    const format = query.data.format;
    const { userId } = authOf(res);
    const tenantId = tenantOf(res);

    // Exported as it stands: a run still issuing (or failed part-way) gives a partial file; the report names the run status.
    let runStatus = '';
    const sources = await withTenant(ctx.pool, tenantId, async (tx) => {
      const found = await tx.client.query<{ status: string }>('SELECT status FROM batches WHERE id = $1', [batchId]);
      if (found.rowCount === 0) throw new HttpError(404, 'NOT_FOUND');
      runStatus = found.rows[0]!.status;
      const r = await tx.client.query<Row>(
        `SELECT t.name AS org_name, e.name AS event_name, e.starts_on::text AS starts_on, e.ends_on::text AS ends_on,
                c.public_id, c.status, c.issued_at, r.full_name, r.email, r.external_id, r.fields
           FROM certificates c
           JOIN recipients r ON r.id = c.recipient_id
           JOIN events e ON e.id = c.event_id
           JOIN tenants t ON t.id = c.tenant_id
          WHERE c.batch_id = $1
          ORDER BY r.row_number, c.id`,
        [batchId],
      );
      if (r.rowCount === 0) throw new HttpError(409, 'NOT_ISSUED');
      // Personal data leaves the system as a file: record who took it (counts only, never values).
      if (format === 'csv') {
        await tx.client.query(
          `INSERT INTO audit_log (tenant_id, actor, action, subject_type, subject_id, detail)
           VALUES ($1, $2, 'batch.exported', 'batch', $3, $4)`,
          [tenantId, userId, batchId, { format: 'nad-skill-v2.1', rows: r.rowCount }],
        );
      }
      return r.rows.map(
        (x): NadSource => ({
          orgName: x.org_name,
          eventName: x.event_name,
          eventStartsOn: x.starts_on,
          eventEndsOn: x.ends_on,
          publicId: x.public_id,
          status: x.status,
          issuedAt: x.issued_at,
          fullName: x.full_name,
          email: x.email,
          externalId: x.external_id,
          fields: x.fields,
        }),
      );
    });

    const { rows, columns } = buildNadSkill(sources);
    res.set('Cache-Control', 'no-store');
    if (format === 'report') {
      res.json({
        experimental: true,
        template: NAD_SKILL_TEMPLATE,
        runStatus,
        certificates: rows.length,
        nadMandatoryBlank: columns.filter((c) => NAD_DIGILOCKER_MANDATORY.has(c.name) && c.blank > 0).map((c) => c.name),
        columns,
        uploadedBy:
          'the institution, in its own NAD account (zip the CSV; the portal previews records before publishing). Only a NAD-registered institution can upload.',
      });
      return;
    }
    log('info', 'nad export', { tenantId, batchId, rows: rows.length });
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="nad-skill-v2.1-experimental-${batchId}.csv"`);
    res.send(toCsv([[...NAD_SKILL_COLUMNS], ...rows]));
  });

  return router;
}

export const exportsModule: AppModule = { name: 'exports', privateRouter: exportsRouter };
