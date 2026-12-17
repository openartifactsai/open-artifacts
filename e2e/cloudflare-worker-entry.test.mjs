// End-to-end test of `OA_WORKER_ENTRY` on `wrangler dev`: the Cloudflare build bundles the file it names
// (`e2e/fixtures/cloudflare-worker-entry.mjs`, the product Worker with one route in front) as the site Worker. Built
// into a folder of its own, so the other Cloudflare suites' `deploy/cloudflare/dist` is untouched.
//
// The path is given relative, as a person types it: the build resolves it from its working directory.
//
// Skipped (with the reason) when deploy/cloudflare has no node_modules. No browser needed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { buildSeparateWorkers, DEPLOY, freePort, startWrangler, wranglerMissing } from './lib/cloudflare.mjs';
import { removeTmp, repoRoot, tmpDir } from './lib/target.mjs';

const T = { timeout: 300000 };
const ENTRY = path.relative(DEPLOY, path.join(repoRoot, 'e2e', 'fixtures', 'cloudflare-worker-entry.mjs'));
const DIST = path.join(DEPLOY, 'dist-e2e-worker-entry');
const ROUTE = '/e2e-worker-entry';

describe('cloudflare: a site Worker built from another entry, under wrangler dev', { skip: wranglerMissing() }, () => {
  let app;
  let server;

  before(async () => {
    const { config } = buildSeparateWorkers({ dist: DIST, name: 'open-artifacts-e2e-worker-entry', env: { OA_WORKER_ENTRY: ENTRY } });
    const port = await freePort();
    app = `http://localhost:${port}`;
    server = await startWrangler({
      port,
      state: tmpDir('cloudflare-worker-entry'),
      config,
      vars: {
        OA_APP_ORIGIN: app,
        OA_CONTENT_ORIGIN: `http://{id}.content.localhost:${port}`,
        OA_SIGNING_KEYS: randomBytes(32).toString('hex'),
        OA_OWNER_KEY: `owner-${randomBytes(12).toString('hex')}`,
      },
      // Any answer: what the routes say is for the cases below.
      ready: async origin => (await fetch(origin, { redirect: 'manual' })).status > 0,
    });
  });

  after(async () => {
    await server?.stop();
    fs.rmSync(DIST, { recursive: true, force: true });
    removeTmp();
  });

  it("the entry's own route answers, with the version from open-artifacts:build", T, async () => {
    const answer = await fetch(`${app}${ROUTE}`);
    assert.equal(answer.status, 200, await answer.clone().text());
    const { version } = JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages', 'host-cloudflare', 'package.json'), 'utf8'));
    assert.deepEqual(await answer.json(), { version });
  });

  it('every other request reaches the product Worker', T, async () => {
    const health = await fetch(`${app}/__open-artifacts/health`);
    assert.equal(health.status, 200, await health.clone().text());
  });

  it('only the site Worker is built from the entry, not the rooms test Worker', () => {
    const bundle = name => fs.readFileSync(path.join(DIST, name, 'worker.js'), 'utf8');
    assert.ok(bundle('site').includes(ROUTE));
    assert.ok(!bundle('rooms').includes(ROUTE));
  });
});
