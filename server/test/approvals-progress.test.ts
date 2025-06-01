// P1 owns issuance/index.ts's routes this phase. Progress with P3's eligibility (needs migrations 0011 and 0013).
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { addMember, createOrg, seedRun, signUp } from './team-helpers.js';
import { createApp } from '../src/app.js';
import type { Services } from '../src/contracts.js';
import { createPool, type Pool } from '../src/db/pool.js';
import { authModule, createAuthGuard } from '../src/modules/auth/index.js';
import { issuanceModule } from '../src/modules/issuance/index.js';
import { urls } from './db-urls.js';

let owner: pg.Client;
let appPool: Pool;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: urls.owner });
  await owner.connect();
  appPool = createPool(urls.app, 'cm-test-p1-progress');
  app = createApp({ role: 'web', pool: appPool, modules: [authModule, issuanceModule], services: {} as Services, authGuard: createAuthGuard({ role: 'web', pool: appPool }) });
});

afterAll(async () => {
  await owner?.end();
  await appPool?.end();
});

it('progress reports ineligible recipients and does not count them as failed; an overridden one is not ineligible', async () => {
  const u = await signUp(app, owner, 'प्रिया शर्मा');
  const org = await createOrg(u);
  const approver = await signUp(app, owner, 'Approver Only');
  await addMember(owner, org, approver.userId, 'approver');
  const run = await seedRun(owner, org, u.userId, 'FAILED'); // one eligible recipient (row 2)
  await owner.query(
    `INSERT INTO recipients (tenant_id, batch_id, row_number, full_name, identity_key, eligible, ineligible_reasons)
     VALUES ($1, $2, 3, 'Ineligible One', 'n:ineligible one', false, '["attendance 62 is below 75"]'),
            ($1, $2, 4, 'Ineligible Two', 'n:ineligible two', false, '["attendance 10 is below 75"]')`,
    [org, run],
  );
  await owner.query(
    "UPDATE recipients SET override_reason = 'Medical leave approved', overridden_by = $2, overridden_at = now() WHERE batch_id = $1 AND row_number = 4",
    [run, u.userId],
  );
  const res = await u.agent.get(`/api/batches/${run}/progress`);
  expect(res.status).toBe(200);
  // 3 recipients: none issued, 1 ineligible (row 3), so 2 failed (row 2 and the overridden row 4).
  expect(res.body).toEqual({ status: 'FAILED', total: 3, issued: 0, withheld: 0, ineligible: 1, failed: 2 });
  // Every member may read progress.
  expect((await approver.agent.get(`/api/batches/${run}/progress`)).status).toBe(200);
});
