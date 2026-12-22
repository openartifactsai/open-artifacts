/**
 * How many D1 round trips the Worker's app requests wait for, one after another: each is a network call to the
 * database, so a person far from it waits for that distance as many times. The D1 fake runs queries made at the same
 * time together, as one wait (`waveMs`), and counts the waits (`waves`): the count follows which queries wait for
 * which, not how long the request took.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApp, type SiteTestApp } from './site-app-fixture.ts';

/** How long a wait lasts: long enough that queries a route makes together, between other awaits, join one. */
const WAVE_MS = 50;

/** The round trips `path` waits for (after one request to warm what the isolate keeps, unless `cold`). */
async function roundTrips(app: SiteTestApp, path: string, options: { cookie?: string; headers?: Record<string, string>; body?: unknown }, cold = false): Promise<number> {
  if (cold) app.site.access.invalidate();
  else await (await app.fetch(path, options)).arrayBuffer();
  app.db.waveMs = WAVE_MS;
  const before = app.db.waves;
  try {
    const response = await app.fetch(path, options);
    await response.arrayBuffer();
    assert.equal(response.status, 200, path);
    return app.db.waves - before;
  } finally {
    app.db.waveMs = 0;
  }
}

test('app requests wait for few D1 round trips: one to know who asks, then what each route reads at once', async () => {
  const app = await makeApp();
  try {
    const ada = await app.person('Ada');
    const bob = await app.person('Bob');
    const cy = await app.person('Cy');
    const boards = [];
    for (let i = 0; i < 5; i++) boards.push(await app.artifact(ada.user, { title: `Board ${i}` }));
    await app.catalog.upsertGrant({ artifactId: boards[1]!.id, subjectKind: 'user', subject: bob.user.id, role: 'editor', createdBy: ada.user.id });
    // Cy opened a viewer link to another board while signed in: the link counts for them (decision 20).
    const { link } = await app.catalog.createLink(boards[2]!.id, 'viewer');
    await app.catalog.setGeneralAccess(boards[2]!.id, 'link');
    await app.catalog.joinUserGuest(link.id, cy.user.id, 'Cy');
    await app.catalog.issueAgentToken({ userId: ada.user.id, label: 'Laptop', harness: 'claude-code', scopes: ['link'], accessTtlMs: 3600_000 });

    const at = {
      home: await roundTrips(app, '/', ada),
      artifacts: await roundTrips(app, '/api/open-artifacts.artifacts', ada),
      folders: await roundTrips(app, '/api/open-artifacts.folders', ada),
      open: await roundTrips(app, `/a/${boards[0]!.id}`, ada),
      detail: await roundTrips(app, `/api/open-artifacts.artifact?id=${boards[0]!.id}`, ada),
      openCold: await roundTrips(app, `/a/${boards[0]!.id}`, ada, true),
      openShared: await roundTrips(app, `/a/${boards[1]!.id}`, bob, true),
      // One more: the link's record is read once the person's opened links are known to include it.
      openLinked: await roundTrips(app, `/a/${boards[2]!.id}`, cy, true),
    };
    // 9886f698 (before #184), without the detail: 3, 5, 6, 8, 13, 14 and 15. The detail was 5 before its reads ran together.
    assert.deepEqual(at, { home: 1, artifacts: 3, folders: 3, open: 3, detail: 3, openCold: 5, openShared: 5, openLinked: 6 });

    // In a folder (an empty one: nothing is shared through it), a person who is not the owner waits for no more: the
    // folder's chain and what on it names them are one query, read while their opened links are.
    const folder = await app.catalog.createFolder({ name: 'Plans', createdBy: ada.user.id });
    for (const board of boards.slice(0, 3)) await app.catalog.moveArtifactToFolder(board.id, folder.id);
    const inFolder = {
      openCold: await roundTrips(app, `/a/${boards[0]!.id}`, ada, true),
      openShared: await roundTrips(app, `/a/${boards[1]!.id}`, bob, true),
      openLinked: await roundTrips(app, `/a/${boards[2]!.id}`, cy, true),
    };
    // 539b779b (the link's record read after the folder's facts): 5, 6 and 7. #199: 5, 6 and 6 (the chain, then what
    // on it names the person).
    assert.deepEqual(inFolder, { openCold: 5, openShared: 5, openLinked: 6 });
  } finally {
    await app.close();
  }
});

test('a Bearer request knows who asks in one D1 round trip, and a revoked or expired token or a disabled user is refused on the next', async () => {
  const app = await makeApp();
  try {
    const ada = await app.person('Ada');
    const issue = async (mcp: boolean) => {
      const issued = await app.catalog.issueAgentToken({ userId: ada.user.id, label: 'Laptop', harness: mcp ? 'mcp' : 'claude-code', scopes: [mcp ? 'artifacts.read' : 'link'], accessTtlMs: 3600_000 });
      if (mcp) {
        await app.catalog.driver.run('INSERT INTO oauth_grants (token_id, client_id, user_id, resource, created_at) VALUES (?, ?, ?, ?, ?)', [issued.token.id, 'client', ada.user.id, `${app.config.appOrigin}/mcp`, new Date().toISOString()]);
      }
      return issued;
    };
    const ask = (mcp: boolean, accessToken: string): [string, { headers: Record<string, string>; body?: unknown }] => {
      const headers = { authorization: `Bearer ${accessToken}`, accept: 'application/json, text/event-stream' };
      return mcp ? ['/mcp', { headers, body: { jsonrpc: '2.0', id: 1, method: 'ping' } }] : ['/api/open-artifacts.link.hello', { headers }];
    };
    const status = async (mcp: boolean, accessToken: string): Promise<number> => {
      const response = await app.fetch(...ask(mcp, accessToken));
      await response.arrayBuffer();
      return response.status;
    };
    const live = [];
    for (const mcp of [false, true]) {
      const name = mcp ? '/mcp' : 'Link';
      const { accessToken, token } = await issue(mcp);
      assert.equal(await roundTrips(app, ...ask(mcp, accessToken)), 1, name);
      await app.catalog.revokeAgentToken(token.id);
      assert.equal(await status(mcp, accessToken), 401, `${name}: revoked`);

      const old = await issue(mcp);
      assert.equal(await status(mcp, old.accessToken), 200, name);
      await app.catalog.driver.run('UPDATE agent_tokens SET access_expires_at = ? WHERE id = ?', [new Date(Date.now() - 1000).toISOString(), old.token.id]);
      assert.equal(await status(mcp, old.accessToken), 401, `${name}: expired`);
      live.push({ mcp, name, accessToken: (await issue(mcp)).accessToken });
    }
    for (const { mcp, name, accessToken } of live) assert.equal(await status(mcp, accessToken), 200, name);
    // The row alone, so that the tokens themselves stay good.
    await app.catalog.driver.run('UPDATE users SET disabled_at = ? WHERE id = ?', [new Date().toISOString(), ada.user.id]);
    for (const { mcp, name, accessToken } of live) assert.equal(await status(mcp, accessToken), 401, `${name}: user disabled`);
  } finally {
    await app.close();
  }
});
