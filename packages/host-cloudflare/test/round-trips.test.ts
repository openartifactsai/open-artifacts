/**
 * How many D1 round trips the Worker's app requests wait for, one after another: each is a network call to the
 * database, so a person far from it waits for that distance as many times. The D1 fake waits {@link DELAY_MS} before
 * each query; a request's round trips are its time divided by that (rounded down, so the Worker's own work does not
 * count). Queries made at the same time count once.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApp, type SiteTestApp } from './site-app-fixture.ts';

const DELAY_MS = 100;

/** The round trips `path` waits for (after one request to warm what the isolate keeps, unless `cold`). */
async function roundTrips(app: SiteTestApp, path: string, options: { cookie: string; body?: unknown }, cold = false): Promise<number> {
  if (cold) app.site.access.invalidate();
  else await (await app.fetch(path, options)).arrayBuffer();
  app.db.delayMs = DELAY_MS;
  try {
    const started = performance.now();
    const response = await app.fetch(path, options);
    await response.arrayBuffer();
    assert.equal(response.status, 200, path);
    return Math.floor((performance.now() - started) / DELAY_MS);
  } finally {
    app.db.delayMs = 0;
  }
}

test('app requests wait for few D1 round trips: one to know who asks, then what each route reads at once', async () => {
  const app = await makeApp();
  try {
    const ada = await app.person('Ada');
    const bob = await app.person('Bob');
    const boards = [];
    for (let i = 0; i < 5; i++) boards.push(await app.artifact(ada.user, { title: `Board ${i}` }));
    await app.catalog.upsertGrant({ artifactId: boards[1]!.id, subjectKind: 'user', subject: bob.user.id, role: 'editor', createdBy: ada.user.id });
    await app.catalog.issueAgentToken({ userId: ada.user.id, label: 'Laptop', harness: 'claude-code', scopes: ['link'], accessTtlMs: 3600_000 });

    const at = {
      home: await roundTrips(app, '/', ada),
      artifacts: await roundTrips(app, '/api/open-artifacts.artifacts', ada),
      folders: await roundTrips(app, '/api/open-artifacts.folders', ada),
      open: await roundTrips(app, `/a/${boards[0]!.id}`, ada),
      openCold: await roundTrips(app, `/a/${boards[0]!.id}`, ada, true),
      openShared: await roundTrips(app, `/a/${boards[1]!.id}`, bob, true),
    };
    // 9886f698 (before #184): 3, 5, 6, 8, 13 and 14.
    assert.deepEqual(at, { home: 1, artifacts: 3, folders: 3, open: 3, openCold: 5, openShared: 5 });
  } finally {
    await app.close();
  }
});
