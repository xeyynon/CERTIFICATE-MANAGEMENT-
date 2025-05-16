import { PgBoss } from 'pg-boss';
import { logError } from './log.js';

export const JOB_SCHEMA = 'pgboss';

/** Every queue the app uses. Queues are created by the migration runner (owner role). */
export const QUEUES = {
  ping: 'system.ping',
  /** Lane 7: issue every recipient of a batch. data: { tenantId, batchId } */
  issueBatch: 'issuance.issue-batch',
  /** Lane 3: re-sign the public copy of a status list. data: { tenantId, statusListId } */
  publishStatusList: 'status.publish',
  /** Lane 8: send one certificate e-mail. data: { tenantId, deliveryId } */
  sendEmail: 'delivery.send-email',
  /** Phase 2, lane P2: deliver one webhook. data: { tenantId, deliveryId } */
  deliverWebhook: 'partners.deliver-webhook',
  /** Phase 2, lane P1: send one invitation e-mail. data: { tenantId, inviteId } */
  sendInvite: 'team.send-invite',
  /** Phase 3, lane S2: write static verify files. data: { tenantId, kind: 'certificate' | 'status-list', id } */
  publishStatic: 'publish.static',
  /** Phase 3, lane S1: add the Data Integrity proof to existing certificates. data: { tenantId, cursor? } */
  resignCredentials: 'standards.resign',
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

/**
 * pg-boss for the app role. It never migrates or creates the schema (the owner does that in
 * migrate.ts); only worker processes run maintenance.
 */
export function createBoss(connectionString: string, opts: { worker: boolean }): PgBoss {
  const boss = new PgBoss({
    connectionString,
    schema: JOB_SCHEMA,
    application_name: opts.worker ? 'cm-worker' : 'cm-web',
    migrate: false,
    createSchema: false,
    supervise: opts.worker,
    schedule: false,
  });
  boss.on('error', (err: Error) => {
    logError('job queue error', err);
  });
  return boss;
}
