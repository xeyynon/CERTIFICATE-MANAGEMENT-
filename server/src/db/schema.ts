// Drizzle mirror of migrations/*.sql (lead-owned contract). The SQL files are the source of truth:
// RLS, grants, checks and triggers live there. Lanes needing a change ask the lead in their report.
import { sql } from 'drizzle-orm';
import { bigserial, customType, date, integer, jsonb, numeric, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { EventKind, OrganisationKind, TemplateLayout } from '../contracts.js';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });
const ts = (name: string) => timestamp(name, { withTimezone: true });

/** The organisation (issuer). Profile fields appear on the verify page and in the credential. */
export const tenants = pgTable('tenants', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  kind: text('kind').$type<OrganisationKind>().notNull().default('other'),
  website: text('website'),
  contactEmail: text('contact_email'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

/** Anything certificates are issued for (DEC-014): a webinar, hackathon, course, membership... */
export const events = pgTable('events', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  name: text('name').notNull(),
  kind: text('kind').$type<EventKind>().notNull().default('other'),
  startsOn: date('starts_on'),
  endsOn: date('ends_on'),
  locationKind: text('location_kind').$type<'online' | 'in_person' | 'hybrid'>(),
  location: text('location'),
  about: text('about'),
  createdAt: ts('created_at').notNull().defaultNow(),
  archivedAt: ts('archived_at'),
});

export const templates = pgTable('templates', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  name: text('name').notNull(),
  defaultRole: text('default_role'),
  createdAt: ts('created_at').notNull().defaultNow(),
  archivedAt: ts('archived_at'),
});

export const templateVersions = pgTable('template_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  templateId: uuid('template_id').notNull(),
  version: integer('version').notNull(),
  backgroundKey: text('background_key').notNull(),
  backgroundSha256: text('background_sha256').notNull(),
  pageWidthPt: numeric('page_width_pt', { mode: 'number' }).notNull(),
  pageHeightPt: numeric('page_height_pt', { mode: 'number' }).notNull(),
  layout: jsonb('layout').$type<TemplateLayout>().notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const batches = pgTable('batches', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  eventId: uuid('event_id').notNull(),
  templateVersionId: uuid('template_version_id').notNull(),
  role: text('role').notNull(),
  source: text('source').$type<'upload' | 'paste'>().notNull().default('upload'),
  emailSubject: text('email_subject'),
  emailBody: text('email_body'),
  name: text('name').notNull(),
  status: text('status').$type<'READY' | 'ISSUING' | 'ISSUED' | 'FAILED'>().notNull().default('READY'),
  rowCount: integer('row_count').notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  issueRequestedAt: ts('issue_requested_at'),
  issuedAt: ts('issued_at'),
});

export const recipients = pgTable('recipients', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  batchId: uuid('batch_id').notNull(),
  rowNumber: integer('row_number').notNull(),
  externalId: text('external_id'),
  fullName: text('full_name').notNull(),
  email: text('email'),
  identityKey: text('identity_key').notNull(),
  fields: jsonb('fields').$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
});

export const statusLists = pgTable('status_lists', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  purpose: text('purpose').$type<'revocation'>().notNull().default('revocation'),
  size: integer('size').notNull().default(131072),
  nextIndex: integer('next_index').notNull().default(0),
  bits: bytea('bits').notNull(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export type CertificateStatus = 'VALID' | 'REVOKED' | 'REPLACED';

export const certificates = pgTable('certificates', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  batchId: uuid('batch_id').notNull(),
  recipientId: uuid('recipient_id').notNull(),
  eventId: uuid('event_id').notNull(),
  role: text('role').notNull(),
  identityKey: text('identity_key').notNull(),
  publicId: text('public_id').notNull(),
  status: text('status').$type<CertificateStatus>().notNull().default('VALID'),
  statusListId: uuid('status_list_id').notNull(),
  statusIndex: integer('status_index').notNull(),
  credentialJwt: text('credential_jwt').notNull(),
  kid: text('kid').notNull(),
  issuedAt: ts('issued_at').notNull().defaultNow(),
  revokedAt: ts('revoked_at'),
  revokeReason: text('revoke_reason'),
  replacedBy: uuid('replaced_by'),
  holderTokenHash: text('holder_token_hash'),
  holderTokenExpiresAt: ts('holder_token_expires_at'),
});

export const deliveries = pgTable('deliveries', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull(),
  certificateId: uuid('certificate_id').notNull(),
  channel: text('channel').$type<'EMAIL'>().notNull().default('EMAIL'),
  toAddress: text('to_address').notNull(),
  status: text('status').$type<'PENDING' | 'SENDING' | 'SENT' | 'FAILED'>().notNull().default('PENDING'),
  attempts: integer('attempts').notNull().default(0),
  lastErrorCode: text('last_error_code'),
  idempotencyKey: text('idempotency_key').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  sentAt: ts('sent_at'),
});

/** Append-only (a trigger refuses UPDATE/DELETE/TRUNCATE). No personal data beyond ids in detail. */
export const auditLog = pgTable('audit_log', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  actor: text('actor').notNull(),
  action: text('action').notNull(),
  subjectType: text('subject_type').notNull(),
  subjectId: text('subject_id').notNull(),
  detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  at: ts('at').notNull().defaultNow(),
});

/** Public projection read by ROLE=verify: only what a public verify answer may show. */
export const publicCredentials = pgTable('public_credentials', {
  publicId: text('public_id').primaryKey(),
  status: text('status').$type<CertificateStatus>().notNull(),
  credentialJwt: text('credential_jwt').notNull(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  tenantId: uuid('tenant_id'),
  certificateId: uuid('certificate_id'),
  issuerName: text('issuer_name'),
  issuerKind: text('issuer_kind'),
  issuerWebsite: text('issuer_website'),
  eventName: text('event_name'),
  role: text('role'),
  holderName: text('holder_name'),
  issuedOn: date('issued_on'),
  replacedByPublicId: text('replaced_by_public_id'),
});

export const publicStatusLists = pgTable('public_status_lists', {
  id: uuid('id').primaryKey(),
  credentialJwt: text('credential_jwt').notNull(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const publicKeys = pgTable('public_keys', {
  kid: text('kid').primaryKey(),
  publicJwk: jsonb('public_jwk').$type<Record<string, string>>().notNull(),
  status: text('status').$type<'ACTIVE' | 'RETIRED'>().notNull().default('ACTIVE'),
  createdAt: ts('created_at').notNull().defaultNow(),
  retiredAt: ts('retired_at'),
});
