// Module registry (lead-owned). Lanes edit only their own modules/<name>/ folder.
import type { PgBoss } from 'pg-boss';
import type { AppModule, Services } from '../contracts.js';
import type { Pool } from '../db/pool.js';
import { authModule } from './auth/index.js';
import { batchesModule } from './batches/index.js';
import { createSigner, credentialsModule } from './credentials/index.js';
import { createDeliveryQueue, deliveryModule } from './delivery/index.js';
import { issuanceModule } from './issuance/index.js';
import { createRenderer } from './render/index.js';
import { brandingModule } from './branding/index.js';
import { exportsModule } from './exports/index.js';
import { createWebhookEmitter, partnersModule } from './partners/index.js';
import { createStaticPublisher, publishModule } from './publish/index.js';
import { createStatusLists, statusModule } from './status/index.js';
import { teamModule } from './team/index.js';
import { createTemplateReader, templatesModule } from './templates/index.js';
import { verifyModule } from './verify/index.js';

export { createAuthGuard } from './auth/index.js';

/** Mount order = this order. */
export const modules: AppModule[] = [
  authModule,
  credentialsModule,
  statusModule,
  templatesModule,
  batchesModule,
  issuanceModule,
  deliveryModule,
  verifyModule,
  teamModule,
  partnersModule,
  publishModule,
  brandingModule,
  exportsModule,
];

export function createServices(pool: Pool, boss?: PgBoss): Services {
  return {
    signer: createSigner(pool),
    status: createStatusLists(boss),
    templates: createTemplateReader(),
    renderer: createRenderer(),
    delivery: createDeliveryQueue(boss),
    webhooks: createWebhookEmitter(boss),
    staticPublish: createStaticPublisher(boss),
  };
}
