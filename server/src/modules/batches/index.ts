// W1 (was lane 6): events and batch ("issue run") import. Routes: MD/sessions/phase1/CONTRACT-v2.md.
// P3 (Phase 2): eligibility rules, overrides, presets and the Google Sheets link source (MD/sessions/phase2/CONTRACT.md).
import express, { type RequestHandler } from 'express';
import multer from 'multer';
import { and, asc, eq, gt, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { EMAIL_PLACEHOLDERS, EVENT_KINDS, HttpError, authOf, tenantOf, type AppModule, type ModuleContext, type Page } from '../../contracts.js';
import { auditLog, batches, certificates, events, recipients, templateVersions } from '../../db/schema.js';
import { withTenant, type Tx } from '../../db/tenant.js';
import { PRESETS } from './presets.js';
import { NO_CONTROL, Rules, evaluate, ruleColumnErrors, type Rule } from './rules.js';
import { cellOf, layoutColumnErrors, parseCsv, parsePasted, parseSheet, type RowError } from './sheet.js';
import { fetchSheetCsv } from './sources.js';

const MAX_UPLOAD = 5 * 1024 * 1024; // the file, or the pasted `rows` text
const INSERT_CHUNK = 1000; // 8 parameters a row; Postgres allows 65,535 a statement

// ---------- input ----------

const text = (max: number) => z.string().trim().min(1).max(max).regex(NO_CONTROL, 'must not contain control characters');
/** Multi-line text (event "about", e-mail body): line breaks allowed, other control characters and bidi overrides not. */
const multiline = (max: number) =>
  z
    .string()
    .transform((s) => s.replace(/\r\n?/gu, '\n').trim())
    .pipe(z.string().min(1).max(max).refine((s) => NO_CONTROL.test(s.replaceAll('\n', '')), 'must not contain control characters'));
/** A blank form field ('' or spaces) means "not given": multipart forms send empty optional fields. */
const blankAsUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

// Event dates are calendar days (z.iso.date() refuses 2026-02-30). Lengths match migrations/0002_core.sql.
const EventFields = z.strictObject({
  name: text(200),
  kind: z.enum(EVENT_KINDS),
  startsOn: z.iso.date().nullable().optional(),
  endsOn: z.iso.date().nullable().optional(),
  locationKind: z.enum(['online', 'in_person', 'hybrid']).nullable().optional(),
  location: text(300).nullable().optional(),
  about: multiline(2000).nullable().optional(),
  /** Archive: any timestamp archives (the server records its own time); null un-archives. */
  archivedAt: z.iso.datetime({ offset: true }).nullable().optional(),
});
const EventCreate = EventFields.omit({ archivedAt: true });
const EventPatch = EventFields.partial().refine((p) => Object.keys(p).length > 0, 'nothing to change');
const datesInOrder = (startsOn: string | null | undefined, endsOn: string | null | undefined) => !startsOn || !endsOn || endsOn >= startsOn;
const DATES_OUT_OF_ORDER = new HttpError(400, 'INVALID_INPUT', [{ path: 'endsOn', code: 'dates_out_of_order' }]);
const EventListQuery = z.object({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  archived: z.enum(['true', 'false']).default('false'),
});

const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/gu;
const placeholdersIn = (t: string | null | undefined) => [...(t ?? '').matchAll(PLACEHOLDER)].map((m) => m[1]!);
/**
 * E-mail text rules shared with delivery (W3): placeholders are `{{key}}` or `{{ key }}` with a key from
 * EMAIL_PLACEHOLDERS; anything else in `{{ }}` is refused. `{{holder_link}}` is refused in the subject: the
 * holder link carries a bearer token, and subject lines end up in mail logs and notifications.
 */
function checkEmailText(subject: string | null | undefined, body: string | null | undefined): void {
  const known = new Set<string>(EMAIL_PLACEHOLDERS);
  const unknown = [...new Set([...placeholdersIn(subject), ...placeholdersIn(body)].filter((p) => !known.has(p)))];
  if (unknown.length > 0) throw new HttpError(422, 'UNKNOWN_PLACEHOLDER', { placeholders: unknown, allowed: EMAIL_PLACEHOLDERS });
  if (placeholdersIn(subject).includes('holder_link')) throw new HttpError(422, 'PLACEHOLDER_NOT_ALLOWED', { field: 'emailSubject', placeholders: ['holder_link'] });
}

const BatchCreate = z.strictObject({
  eventId: z.uuid(),
  templateVersionId: z.uuid(),
  role: text(80),
  name: text(200),
  // Subject: one line (a line break in a mail header is header injection).
  emailSubject: z.preprocess(blankAsUndefined, text(200).optional()),
  emailBody: z.preprocess(blankAsUndefined, multiline(5000).optional()),
  rows: z.preprocess(blankAsUndefined, z.string().optional()),
  sourceUrl: z.preprocess(blankAsUndefined, z.string().trim().max(2000).optional()),
});
/** Draft edits (READY only). A blank or null subject/body goes back to the default text. */
const BatchPatch = z
  .strictObject({
    role: text(80),
    name: text(200),
    emailSubject: z.preprocess((v) => blankAsUndefined(v) ?? null, text(200).nullable()),
    emailBody: z.preprocess((v) => blankAsUndefined(v) ?? null, multiline(5000).nullable()),
  })
  .partial()
  .refine((p) => Object.keys(p).length > 0, 'nothing to change');
const IdParam = z.object({ id: z.uuid() });
const RecipientParam = z.object({ id: z.uuid(), recipientId: z.uuid() });
const RulesBody = z.strictObject({ rules: Rules });
/** An override needs a reason (3-500 characters, one line), like a return or reject in approvals. */
const OverrideBody = z.strictObject({ reason: text(500).pipe(z.string().min(3)) });
const PageQuery = z.object({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

function input<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const r = schema.safeParse(value);
  if (!r.success) throw new HttpError(400, 'INVALID_INPUT', r.error.issues.map((i) => ({ path: i.path.join('.'), code: i.code })));
  return r.data;
}

// ---------- paging: newest first on (created_at, id); the cursor keeps Postgres' microseconds ----------

type Keyed = { createdAt: unknown; id: unknown };
const PG_TIMESTAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/; // timestamptz::text
const encodeCursor = (at: string, id: string) => Buffer.from(JSON.stringify([at, id])).toString('base64url');
function newerThan(t: Keyed, cursor: string | undefined): SQL | undefined {
  if (!cursor) return undefined;
  let at: unknown, id: unknown;
  try {
    [at, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown[];
  } catch {
    throw new HttpError(400, 'INVALID_CURSOR');
  }
  if (typeof at !== 'string' || !PG_TIMESTAMP.test(at) || !z.uuid().safeParse(id).success) throw new HttpError(400, 'INVALID_CURSOR');
  return sql`(${t.createdAt}, ${t.id}) < (${at}::timestamptz, ${id}::uuid)`;
}
function page<T extends { id: string }>(rows: Array<T & { cursorAt: string }>, limit: number): Page<T> {
  const items = rows.slice(0, limit).map(({ cursorAt: _, ...rest }) => rest as unknown as T);
  const last = rows.length > limit ? rows[limit - 1] : undefined;
  return { items, nextCursor: last ? encodeCursor(last.cursorAt, last.id) : null };
}
const cursorAt = (col: unknown) => sql<string>`${col}::text`;

async function audit(tx: Tx, tenantId: string, actor: string, action: string, subjectType: string, subjectId: string, detail: Record<string, unknown>) {
  await tx.db.insert(auditLog).values({ tenantId, actor, action, subjectType, subjectId, detail });
}

// ---------- upload ----------

// fieldSize: the pasted `rows` text may be as large as a file; every other field is length-checked by zod.
// Worst case held in memory per request: one 5 MB file or one 5 MB `rows` field, plus 7 small fields
// (eventId, templateVersionId, role, name, emailSubject, emailBody, sourceUrl).
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD, files: 1, fields: 8, fieldSize: MAX_UPLOAD, parts: 9 } });
/** multer's errors carry no HTTP status; map them so the app answers 413/400, not 500. */
const readUpload: RequestHandler = (req, res, next) => {
  upload.single('file')(req, res, (err: unknown) => {
    if (!err) return next();
    const code = (err as { code?: unknown }).code;
    if (code === 'LIMIT_FILE_SIZE') return next(new HttpError(413, 'FILE_TOO_LARGE', { maxBytes: MAX_UPLOAD }));
    if (code === 'LIMIT_FIELD_VALUE') return next(new HttpError(413, 'FIELD_TOO_LARGE', { maxBytes: MAX_UPLOAD }));
    next(new HttpError(400, 'INVALID_UPLOAD'));
  });
};

/** A recipient as listed. Eligibility columns are P3's (not in the Drizzle mirror). */
const recipientColumns = {
  id: recipients.id,
  rowNumber: recipients.rowNumber,
  externalId: recipients.externalId,
  fullName: recipients.fullName,
  email: recipients.email,
  fields: recipients.fields,
  eligible: sql<boolean>`"recipients"."eligible"`,
  ineligibleReasons: sql<string[] | null>`"recipients"."ineligible_reasons"`,
  overrideReason: sql<string | null>`"recipients"."override_reason"`,
  overriddenBy: sql<string | null>`"recipients"."overridden_by"`,
  overriddenAt: sql<string | null>`"recipients"."overridden_at"`,
};

const eventColumns = {
  id: events.id,
  name: events.name,
  kind: events.kind,
  startsOn: events.startsOn,
  endsOn: events.endsOn,
  locationKind: events.locationKind,
  location: events.location,
  about: events.about,
  archivedAt: events.archivedAt,
  createdAt: events.createdAt,
};

const batchColumns = {
  id: batches.id,
  name: batches.name,
  eventId: batches.eventId,
  role: batches.role,
  templateVersionId: batches.templateVersionId,
  source: batches.source,
  emailSubject: batches.emailSubject,
  emailBody: batches.emailBody,
  status: batches.status,
  rowCount: batches.rowCount,
  createdAt: batches.createdAt,
  // Lead, 2026-12-10 (P4 request): lets the web app disable Approve for the run's creator (maker-checker).
  createdBy: batches.createdBy,
  issueRequestedAt: batches.issueRequestedAt,
  issuedAt: batches.issuedAt,
  // P3 columns are not in the Drizzle mirror (schema.ts is lead-owned; change request in the P3 report).
  ruleSetId: sql<string | null>`"batches"."rule_set_id"`,
  ruleVersion: sql<number | null>`(SELECT rs.version FROM rule_sets rs WHERE rs.id = "batches"."rule_set_id")`,
};

/** Statuses in which a run is still a draft: editable, deletable, and open to eligibility overrides. RETURNED is P1's (0011). */
const DRAFT_STATUSES: readonly string[] = ['READY', 'RETURNED'];

type RuleSetRow = { id: string; version: number; rules: Rule[]; created_by: string; created_at: string };
const RULE_SET_SELECT = `SELECT id, version, rules, created_by, created_at FROM rule_sets`;
const ruleSetOut = (eventId: string, rs: RuleSetRow | undefined) => ({
  eventId,
  ruleSetId: rs?.id ?? null,
  version: rs?.version ?? null,
  rules: rs?.rules ?? [],
  createdBy: rs?.created_by ?? null,
  createdAt: rs?.created_at ?? null,
});
async function currentRuleSet(tx: Tx, eventId: string): Promise<RuleSetRow | undefined> {
  return (await tx.client.query<RuleSetRow>(`${RULE_SET_SELECT} WHERE event_id = $1 ORDER BY version DESC LIMIT 1`, [eventId])).rows[0];
}
async function eventExists(tx: Tx, id: string, lock = false): Promise<void> {
  // FOR NO KEY UPDATE serialises rule versions of one event (two PUTs would both take max + 1).
  const r = await tx.client.query(`SELECT 1 FROM events WHERE id = $1${lock ? ' FOR NO KEY UPDATE' : ''}`, [id]);
  if (r.rowCount === 0) throw new HttpError(404, 'NOT_FOUND');
}

function router({ pool }: ModuleContext): express.Router {
  const r = express.Router();

  // ----- events -----

  r.get('/events', async (req, res) => {
    const tenantId = tenantOf(res);
    const q = input(EventListQuery, req.query);
    const rows = await withTenant(pool, tenantId, ({ db }) =>
      db
        .select({ ...eventColumns, cursorAt: cursorAt(events.createdAt) })
        .from(events)
        .where(and(q.archived === 'true' ? isNotNull(events.archivedAt) : isNull(events.archivedAt), newerThan(events, q.cursor)))
        .orderBy(sql`${events.createdAt} DESC, ${events.id} DESC`)
        .limit(q.limit + 1),
    );
    res.json(page(rows, q.limit));
  });

  r.get('/events/:id', async (req, res) => {
    const tenantId = tenantOf(res);
    const { id } = input(IdParam, req.params);
    const event = await withTenant(pool, tenantId, async ({ db }) => (await db.select(eventColumns).from(events).where(eq(events.id, id)))[0]);
    if (!event) throw new HttpError(404, 'NOT_FOUND');
    res.json(event);
  });

  r.post('/events', async (req, res) => {
    const tenantId = tenantOf(res);
    const body = input(EventCreate, req.body);
    if (!datesInOrder(body.startsOn, body.endsOn)) throw DATES_OUT_OF_ORDER;
    const created = await withTenant(pool, tenantId, async (tx) => {
      const [e] = await tx.db.insert(events).values({ tenantId, ...body }).returning(eventColumns);
      await audit(tx, tenantId, authOf(res).userId, 'event.created', 'event', e!.id, {});
      return e!;
    });
    res.status(201).json(created);
  });

  r.patch('/events/:id', async (req, res) => {
    const tenantId = tenantOf(res);
    const { id } = input(IdParam, req.params);
    const { archivedAt, ...body } = input(EventPatch, req.body);
    const updated = await withTenant(pool, tenantId, async (tx) => {
      // Locked so the date-order check sees the dates this update will sit next to.
      const [current] = await tx.db.select({ startsOn: events.startsOn, endsOn: events.endsOn, archivedAt: events.archivedAt }).from(events).where(eq(events.id, id)).for('update');
      if (!current) throw new HttpError(404, 'NOT_FOUND');
      const startsOn = body.startsOn === undefined ? current.startsOn : body.startsOn;
      const endsOn = body.endsOn === undefined ? current.endsOn : body.endsOn;
      if (!datesInOrder(startsOn, endsOn)) throw DATES_OUT_OF_ORDER;
      // Archiving keeps the first archive time; the server's clock, never the client's.
      const archive = archivedAt === undefined ? {} : { archivedAt: archivedAt === null ? null : (current.archivedAt ?? sql`now()`) };
      const [e] = await tx.db.update(events).set({ ...body, ...archive }).where(eq(events.id, id)).returning(eventColumns);
      const changed = Object.keys(body).concat(archivedAt === undefined ? [] : ['archivedAt']);
      await audit(tx, tenantId, authOf(res).userId, 'event.updated', 'event', id, { changed });
      return e!;
    });
    res.json(updated);
  });

  // ----- batches -----

  r.post('/batches', readUpload, async (req, res) => {
    const tenantId = tenantOf(res);
    const { rows: pasted, sourceUrl, ...body } = input(BatchCreate, req.body);
    const given = [req.file, pasted, sourceUrl].filter((x) => x !== undefined).length;
    if (given > 1) throw new HttpError(400, 'ONE_SOURCE_ONLY');
    if (given === 0) throw new HttpError(400, 'FILE_REQUIRED');
    checkEmailText(body.emailSubject, body.emailBody);
    const actor = authOf(res).userId;
    const source = req.file ? 'upload' : pasted !== undefined ? 'paste' : 'url';
    // Fetched and parsed before the transaction so a big sheet doesn't hold a connection; the layout and rule checks are inside.
    const sheet = req.file
      ? await parseSheet(req.file.buffer, req.file.originalname)
      : pasted !== undefined
        ? parsePasted(pasted)
        : parseCsv(await fetchSheetCsv(sourceUrl!));

    const batch = await withTenant(pool, tenantId, async (tx) => {
      // RLS makes another tenant's event or template version invisible: both answer 404.
      const [event] = await tx.db.select({ id: events.id }).from(events).where(eq(events.id, body.eventId));
      if (!event) throw new HttpError(404, 'NOT_FOUND', { field: 'eventId' });
      // FOR SHARE: the layout can't change under us before the batch that uses it is committed
      // (the templates module takes FOR UPDATE on this row when it saves a layout).
      const [version] = await tx.db
        .select({ layout: templateVersions.layout })
        .from(templateVersions)
        .where(eq(templateVersions.id, body.templateVersionId))
        .for('share');
      if (!version) throw new HttpError(404, 'NOT_FOUND', { field: 'templateVersionId' });

      // The event's current rules. A version never changes once written, so no lock: a PUT landing now
      // makes a newer version, and this batch records the one it was checked against.
      const ruleSet = await currentRuleSet(tx, body.eventId);
      const rules = ruleSet?.rules ?? [];

      // Layout and rule columns are checked only once the header could be read.
      const errors: RowError[] = [
        ...(sheet.columns ? layoutColumnErrors(version.layout, sheet.columns) : []),
        ...(sheet.headers && ruleSet ? ruleColumnErrors(rules, sheet.headers, ruleSet.version) : []),
        ...sheet.errors,
      ];
      if (errors.length > 0) throw new HttpError(422, 'INVALID_ROWS', { errors });

      // Ineligible rows are saved and listed, not errors; a cell that is not a strict number is an error.
      // shortcut: NOT_A_NUMBER shows only once the sheet has no other errors (the parser returns no rows then);
      // evaluate inside parseTable if organisers ask for every error in one pass.
      const ineligible: Array<{ rowNumber: number; reasons: string[] }> = [];
      for (const row of sheet.rows) {
        const e = evaluate(rules, (c) => cellOf(row, c));
        for (const x of e.errors) errors.push({ row: row.rowNumber, ...x });
        if (e.reasons.length > 0) ineligible.push({ rowNumber: row.rowNumber, reasons: e.reasons });
      }
      if (errors.length > 0) throw new HttpError(422, 'INVALID_ROWS', { errors });

      const [b] = await tx.db
        .insert(batches)
        .values({ tenantId, ...body, source: sql`${source}`, rowCount: sheet.rows.length, createdBy: actor }) // 'url' is P3's; the mirror's type lacks it
        .returning(batchColumns);
      for (let i = 0; i < sheet.rows.length; i += INSERT_CHUNK) {
        await tx.db.insert(recipients).values(sheet.rows.slice(i, i + INSERT_CHUNK).map((row) => ({ tenantId, batchId: b!.id, ...row })));
      }
      if (ruleSet) await tx.client.query('UPDATE batches SET rule_set_id = $1 WHERE id = $2', [ruleSet.id, b!.id]);
      if (ineligible.length > 0) {
        await tx.client.query(
          `UPDATE recipients r SET eligible = false, ineligible_reasons = u.reasons
             FROM unnest($2::int[], $3::jsonb[]) AS u(row_number, reasons)
            WHERE r.batch_id = $1 AND r.row_number = u.row_number`,
          [b!.id, ineligible.map((x) => x.rowNumber), ineligible.map((x) => JSON.stringify(x.reasons))],
        );
      }
      // Ids and counts only: the role and e-mail text are free text.
      await audit(tx, tenantId, actor, 'batch.created', 'batch', b!.id, {
        eventId: body.eventId,
        templateVersionId: body.templateVersionId,
        source,
        rowCount: sheet.rows.length,
        ruleSetId: ruleSet?.id ?? null,
        ineligible: ineligible.length,
      });
      return { ...b!, ruleSetId: ruleSet?.id ?? null, ruleVersion: ruleSet?.version ?? null, ineligible: ineligible.length, overridden: 0 };
    });
    res.status(201).json(batch);
  });

  r.get('/batches', async (req, res) => {
    const tenantId = tenantOf(res);
    const q = input(PageQuery.extend({ eventId: z.uuid().optional() }), req.query);
    const rows = await withTenant(pool, tenantId, ({ db }) =>
      db
        .select({ ...batchColumns, eventName: events.name, cursorAt: cursorAt(batches.createdAt) })
        .from(batches)
        .innerJoin(events, eq(events.id, batches.eventId))
        .where(and(q.eventId ? eq(batches.eventId, q.eventId) : undefined, newerThan(batches, q.cursor)))
        .orderBy(sql`${batches.createdAt} DESC, ${batches.id} DESC`)
        .limit(q.limit + 1),
    );
    res.json(page(rows, q.limit));
  });
  r.get('/batches/:id', async (req, res) => {
    const tenantId = tenantOf(res);
    const { id } = input(IdParam, req.params);
    const detail = await withTenant(pool, tenantId, async ({ db }) => {
      const [b] = await db.select({ ...batchColumns, eventName: events.name }).from(batches).innerJoin(events, eq(events.id, batches.eventId)).where(eq(batches.id, id));
      if (!b) throw new HttpError(404, 'NOT_FOUND');
      const [n] = await db
        .select({
          n: sql<number>`count(*)::int`,
          ineligible: sql<number>`(count(*) FILTER (WHERE NOT "recipients"."eligible" AND "recipients"."override_reason" IS NULL))::int`,
          overridden: sql<number>`(count(*) FILTER (WHERE "recipients"."override_reason" IS NOT NULL))::int`,
        })
        .from(recipients)
        .where(eq(recipients.batchId, id));
      const byStatus = await db
        .select({ status: certificates.status, n: sql<number>`count(*)::int` })
        .from(certificates)
        .where(eq(certificates.batchId, id))
        .groupBy(certificates.status);
      const counts = { VALID: 0, REVOKED: 0, REPLACED: 0 };
      for (const s of byStatus) counts[s.status] = s.n;
      return { ...b, recipientCount: n?.n ?? 0, ineligible: n?.ineligible ?? 0, overridden: n?.overridden ?? 0, certificates: counts };
    });
    res.json(detail);
  });

  // ----- drafts: a READY or RETURNED batch (never issued) can be edited or deleted -----

  /** Locks the batch row; 404 if it is not this tenant's, 409 unless it is still a draft (READY, or RETURNED by an approver). */
  async function lockDraft(tx: Tx, id: string, code: string) {
    const [b] = await tx.db.select({ status: batches.status, eventId: batches.eventId, rowCount: batches.rowCount }).from(batches).where(eq(batches.id, id)).for('update');
    if (!b) throw new HttpError(404, 'NOT_FOUND');
    if (!DRAFT_STATUSES.includes(b.status)) throw new HttpError(409, code, { status: b.status });
    return b;
  }

  r.patch('/batches/:id', async (req, res) => {
    const tenantId = tenantOf(res);
    const { id } = input(IdParam, req.params);
    const body = input(BatchPatch, req.body);
    const updated = await withTenant(pool, tenantId, async (tx) => {
      await lockDraft(tx, id, 'NOT_EDITABLE');
      const [current] = await tx.db.select({ emailSubject: batches.emailSubject, emailBody: batches.emailBody }).from(batches).where(eq(batches.id, id));
      checkEmailText(body.emailSubject === undefined ? current!.emailSubject : body.emailSubject, body.emailBody === undefined ? current!.emailBody : body.emailBody);
      const [b] = await tx.db.update(batches).set(body).where(eq(batches.id, id)).returning(batchColumns);
      await audit(tx, tenantId, authOf(res).userId, 'batch.updated', 'batch', id, { changed: Object.keys(body) });
      return b!;
    });
    res.json(updated);
  });

  r.delete('/batches/:id', async (req, res) => {
    const tenantId = tenantOf(res);
    const { id } = input(IdParam, req.params);
    await withTenant(pool, tenantId, async (tx) => {
      const b = await lockDraft(tx, id, 'NOT_DELETABLE');
      // A draft was never issued; checked anyway, since a certificate must never lose its batch.
      const [c] = await tx.db.select({ n: sql<number>`count(*)::int` }).from(certificates).where(eq(certificates.batchId, id));
      if (c!.n > 0) throw new HttpError(409, 'NOT_DELETABLE', { status: b.status, certificates: c!.n });
      // Lead, 2026-12-10: a run that anyone has voted on keeps its approval history (who decided, when, why).
      // It can still be edited and resubmitted while RETURNED, but never deleted.
      const v = await tx.client.query<{ n: number }>('SELECT count(*)::int AS n FROM batch_approvals WHERE batch_id = $1', [id]);
      if (v.rows[0]!.n > 0) throw new HttpError(409, 'HAS_APPROVAL_HISTORY', { status: b.status, votes: v.rows[0]!.n });
      await tx.db.delete(recipients).where(eq(recipients.batchId, id));
      await tx.db.delete(batches).where(eq(batches.id, id));
      await audit(tx, tenantId, authOf(res).userId, 'batch.deleted', 'batch', id, { eventId: b.eventId, rowCount: b.rowCount });
    });
    res.status(204).end();
  });

  r.get('/batches/:id/recipients', async (req, res) => {
    const tenantId = tenantOf(res);
    const { id } = input(IdParam, req.params);
    const q = input(PageQuery.extend({ cursor: z.coerce.number().int().min(1).optional(), eligible: z.enum(['true', 'false']).optional() }), req.query);
    const result = await withTenant(pool, tenantId, async ({ db }) => {
      const [b] = await db.select({ id: batches.id }).from(batches).where(eq(batches.id, id));
      if (!b) throw new HttpError(404, 'NOT_FOUND');
      const rows = await db
        .select(recipientColumns)
        .from(recipients)
        .where(
          and(
            eq(recipients.batchId, id),
            q.cursor === undefined ? undefined : gt(recipients.rowNumber, q.cursor),
            // ?eligible=false lists the rows the rules held back (overridden or not).
            q.eligible === undefined ? undefined : sql`"recipients"."eligible" = ${q.eligible === 'true'}`,
          ),
        )
        .orderBy(asc(recipients.rowNumber))
        .limit(q.limit + 1);
      const items = rows.slice(0, q.limit);
      return { items, nextCursor: rows.length > q.limit ? String(items[items.length - 1]!.rowNumber) : null };
    });
    res.json(result);
  });

  // ----- eligibility overrides: an ineligible recipient is issued after all, with a reason (before issue) -----

  r.post('/batches/:id/recipients/:recipientId/override', async (req, res) => {
    const tenantId = tenantOf(res);
    const { id, recipientId } = input(RecipientParam, req.params);
    const { reason } = input(OverrideBody, req.body);
    const actor = authOf(res).userId;
    const out = await withTenant(pool, tenantId, async (tx) => {
      // The batch lock orders this against issue (which locks the same row): once ISSUING, no more overrides.
      await lockDraft(tx, id, 'NOT_EDITABLE');
      const cur = await tx.client.query<{ eligible: boolean; override_reason: string | null }>(
        'SELECT eligible, override_reason FROM recipients WHERE id = $1 AND batch_id = $2 FOR UPDATE',
        [recipientId, id],
      );
      const rec = cur.rows[0];
      if (!rec) throw new HttpError(404, 'NOT_FOUND');
      if (rec.eligible) throw new HttpError(409, 'NOT_INELIGIBLE');
      if (rec.override_reason !== null) throw new HttpError(409, 'ALREADY_OVERRIDDEN');
      await tx.client.query('UPDATE recipients SET override_reason = $1, overridden_by = $2, overridden_at = now() WHERE id = $3', [reason, actor, recipientId]);
      // The reason is free text: it stays on the recipient row, not in the audit detail.
      await audit(tx, tenantId, actor, 'recipient.override', 'recipient', recipientId, { batchId: id });
      const [row] = await tx.db.select(recipientColumns).from(recipients).where(eq(recipients.id, recipientId));
      return row!;
    });
    res.json(out);
  });

  // ----- eligibility rules: versioned per event; a version never changes once written -----

  r.get('/events/:id/rules', async (req, res) => {
    const tenantId = tenantOf(res);
    const { id } = input(IdParam, req.params);
    const out = await withTenant(pool, tenantId, async (tx) => {
      await eventExists(tx, id);
      return ruleSetOut(id, await currentRuleSet(tx, id));
    });
    res.json(out);
  });

  r.put('/events/:id/rules', async (req, res) => {
    const tenantId = tenantOf(res);
    const { id } = input(IdParam, req.params);
    const { rules } = input(RulesBody, req.body);
    const actor = authOf(res).userId;
    const out = await withTenant(pool, tenantId, async (tx) => {
      await eventExists(tx, id, true);
      const ins = await tx.client.query<RuleSetRow>(
        `INSERT INTO rule_sets (tenant_id, event_id, version, rules, created_by)
         SELECT $1, $2, COALESCE(max(version), 0) + 1, $3, $4 FROM rule_sets WHERE event_id = $2
         RETURNING id, version, rules, created_by, created_at`,
        [tenantId, id, JSON.stringify(rules), actor],
      );
      const rs = ins.rows[0]!;
      await audit(tx, tenantId, actor, 'rules.updated', 'event', id, { ruleSetId: rs.id, version: rs.version, ruleCount: rules.length });
      return ruleSetOut(id, rs);
    });
    res.status(201).json(out);
  });

  r.get('/events/:id/rules/versions', async (req, res) => {
    const tenantId = tenantOf(res);
    const { id } = input(IdParam, req.params);
    const items = await withTenant(pool, tenantId, async (tx) => {
      await eventExists(tx, id);
      // shortcut: every version in one answer, no paging; page it if an event ever has hundreds of versions.
      const r = await tx.client.query<RuleSetRow & { used_by: number }>(
        `SELECT rs.id, rs.version, rs.rules, rs.created_by, rs.created_at,
                (SELECT count(*)::int FROM batches b WHERE b.rule_set_id = rs.id) AS used_by
           FROM rule_sets rs WHERE rs.event_id = $1 ORDER BY rs.version DESC`,
        [id],
      );
      return r.rows.map((x) => ({ ...ruleSetOut(id, x), usedByBatches: x.used_by }));
    });
    res.json({ items });
  });

  // ----- presets: static (presets.ts) -----

  r.get('/presets', (_req, res) => {
    tenantOf(res);
    res.json({ items: PRESETS });
  });

  return r;
}

export const batchesModule: AppModule = { name: 'batches', privateRouter: router };
