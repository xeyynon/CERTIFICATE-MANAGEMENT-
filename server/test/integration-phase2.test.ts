// Lead integration (2026-12-10): where P1's approvals meet P3's run drafts.
import pg from 'pg';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, createOrg, seedRun, setPolicy, signUp } from './team-helpers.js';
import { createApp } from '../src/app.js';
import type { Services } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { createBoss } from '../src/jobs.js';
import { authModule, createAuthGuard } from '../src/modules/auth/index.js';
import { batchesModule } from '../src/modules/batches/index.js';
import { issuanceModule } from '../src/modules/issuance/index.js';
import { teamModule } from '../src/modules/team/index.js';
import { urls } from './db-urls.js';

let owner: pg.Client;
let appPool: Pool;
let boss: PgBoss;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  appPool = createPool(urls.app, 'cm-test-integration-p2', 10);
  boss = createBoss(urls.app, { worker: false });
  await boss.start();
  const services = { webhooks: { emit: async () => {} } } as unknown as Services;
  app = createApp({ role: 'web', pool: appPool, modules: [authModule, teamModule, batchesModule, issuanceModule], services, boss, authGuard: createAuthGuard({ role: 'web', pool: appPool }) });
});
afterAll(async () => {
  await boss?.stop({ graceful: false });
  await owner?.end();
  await appPool?.end();
});

describe('a run with approval history', () => {
  it('can be edited after it is returned, but never deleted', async () => {
    const ownerU = await signUp(app, owner, 'Owner Person');
    const org = await createOrg(ownerU);
    const issuer = await signUp(app, owner, 'Issuer Person');
    const approver = await signUp(app, owner, 'Approver Person');
    await addMember(owner, org, issuer.userId, 'issuer');
    await addMember(owner, org, approver.userId, 'approver');
    await setPolicy(owner, org, 1);
    const run = await seedRun(owner, org, issuer.userId);

    expect((await issuer.agent.post(`/api/batches/${run}/submit`).send({})).status).toBe(200);
    expect((await approver.agent.post(`/api/batches/${run}/return`).send({ reason: 'Wrong event on the sheet' })).status).toBe(200);

    const del = await issuer.agent.delete(`/api/batches/${run}`);
    expect(del.status).toBe(409);
    expect(del.body.error).toBe('HAS_APPROVAL_HISTORY');
    expect((await owner.query('SELECT count(*)::int AS n FROM batch_approvals WHERE batch_id = $1', [run])).rows[0].n).toBe(1);

    const edit = await issuer.agent.patch(`/api/batches/${run}`).send({ name: 'Corrected run' });
    expect(edit.status).toBe(200);
    expect((await issuer.agent.post(`/api/batches/${run}/submit`).send({})).status).toBe(200);
  });

  it('a draft nobody voted on can still be deleted', async () => {
    const ownerU = await signUp(app, owner, 'Owner Two');
    const org = await createOrg(ownerU);
    const run = await seedRun(owner, org, ownerU.userId);
    expect((await ownerU.agent.delete(`/api/batches/${run}`)).status).toBe(204);
  });
});
