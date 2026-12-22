/**
 * The Library API on the host (`/api/open-artifacts.*`), as the Shell and the home page call it: the person's
 * artifacts with their role on each, rename and per-person pins, trash and restore, the archive, an uploaded
 * archive as a new artifact (decision 21), the Shell's boot, and Ask (a request into the owner's outbox).
 */

import {
  ARCHIVE_CONTENT_TYPE,
  DESIGN_SYSTEM_ERRORS,
  DESIGN_SYSTEM_TYPE,
  FOLDER_ERRORS,
  FOLDER_ID,
  LIBRARY_ROUTES,
  askRequestText,
  folderDescendants,
  type ArtifactDetail,
  type AskRequest,
  type CloudAskAnswer,
  type DesignSystemDefaultRequest,
  type DesignSystemDefaultResponse,
  type UpdateArtifactRequest,
  type WakeRequestItem,
} from '@openartifactsai/protocol';
import { renameArtifact } from '../titles.ts';
import { newArtifactId, purgeArtifact } from '../catalog/catalog.ts';
import { randomId } from '../crypto.ts';
import { fileInDefaultFolder } from '../default-filing.ts';
import { loadPrincipal, principalRef, type PrincipalRef } from '../authz/access.ts';
import { folderRoles } from '../authz/folders.ts';
import { effectiveRole } from '../authz/roles.ts';
import { httpError, json, readBody, readJson, type Router } from '../http.ts';
import type { ArtifactRole, ArtifactRow } from '../types.ts';
import type { GrantSubjectQuery } from '../catalog/catalog.ts';
import { emitEvent, eventBase, guards } from '../plugins/hooks.ts';
import { userInfo } from '../plugins/registry.ts';
import { IMPORT_MAX_BYTES, type AppCtx } from './services.ts';
import { openToEveryone } from '../design-defaults.ts';
import { artifactView, artifactViewFor, cloudAgent, designDefaultsOf, noArtifact, personOf, reach, shellBoot, signedIn, visit } from './views.ts';

/** Cap on a Library write's JSON body. */
export const LIBRARY_BODY_BYTES = 64 * 1024;
/** Longest title. */
export const MAX_TITLE = 200;

const invalid = (message: string): Error => httpError('invalid_argument', message, { status: 400 });
const refused = (message: string): Error => httpError('not_granted', message, { status: 403 });
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** The `id` of a JSON write body. */
async function bodyWithId<T extends { id: string }>(request: Request): Promise<T> {
  const body = await readJson<unknown>(request, LIBRARY_BODY_BYTES);
  if (!isRecord(body) || typeof body.id !== 'string' || !body.id) throw invalid('The body is {id, …}.');
  return body as unknown as T;
}

/** Whether the role may download the folder or export: anyone but a viewer, a viewer when the owner allows it. */
export function mayExport(role: ArtifactRole, artifact: Pick<ArtifactRow, 'settings'>): boolean {
  return role !== 'viewer' || artifact.settings.viewersCanExport;
}

/** Whether the role may ask the owner's agent: the owner, an editor when the owner allows it. */
export function mayAsk(role: ArtifactRole, artifact: Pick<ArtifactRow, 'settings'>): boolean {
  return role === 'owner' || (role === 'editor' && artifact.settings.editorsCanAskAgent);
}

/**
 * The artifacts a person (or their agent) can open, each with their role on it, the person's pin and whether it is
 * shared: what `AccessCache.role` answers row by row, worked out from one read ({@link Catalog.listArtifactsWithAccess})
 * so the number of queries does not grow with the list. The principal is loaded as the catalog has it now (decision
 * 15); `query` names who the grants are matched against. Without `trashed`, trashed artifacts are left out. Each
 * comes with the library folder it is in (`folderId`) when the person has a role on that folder, else `null`: an
 * artifact shared with them by itself is at their top level. With `folder`, only that visible folder and its descendants count.
 */
export async function artifactsWithRoles(
  ctx: Pick<AppCtx, 'catalog' | 'config' | 'now'> & Partial<Pick<AppCtx, 'access' | 'plugins'>>,
  ref: PrincipalRef,
  query: GrantSubjectQuery,
  options: { trashed?: boolean; folder?: string } = {},
): Promise<Array<{ row: ArtifactRow; role: ArtifactRole; pinned: boolean; shared: boolean; folderId: string | null }>> {
  const now = ctx.now();
  const [listed, principal] = await Promise.all([
    ctx.catalog.listArtifactsWithAccess(query, { trashed: options.trashed, sharing: { config: ctx.config, at: now.toISOString() } }),
    loadPrincipal(ctx.catalog, ctx.config, ref, { groupsOf: (id) => ctx.catalog.userGroups(id) }),
  ]);
  if (!principal) return [];
  // Check the root even for an empty result. A share on an artifact alone never reveals its folder.
  const folderRole = folderRoles(principal, listed.folders, ctx.config, now);
  let subtree: Set<string> | undefined;
  if (options.folder !== undefined) {
    if (!folderRole(options.folder).role) throw httpError(FOLDER_ERRORS.notFound, 'No such folder, or it is not shared with you.', { status: 404 });
    subtree = folderDescendants(listed.folders.folders, options.folder).add(options.folder);
  }

  // A plugin with `authz.role` may change each role, and one with `authz.artifacts` may add artifacts: one more
  // read for the access generation and one for the added rows, whatever the list's length. All artifacts of a
  // visible folder are already candidates, so plugin additions can only contribute to the unfiltered list.
  const access = ctx.access?.hasPluginRoles ? ctx.access : undefined;
  const rows: Array<ArtifactRow & { shared: boolean; folderId?: string | null }> = [...listed.rows];
  let generation = 1;
  if (ctx.plugins || access) {
    const [stamp, extra] = await Promise.all([
      access ? ctx.catalog.accessStamp() : undefined,
      ctx.plugins?.hasArtifactsHook && !options.trashed && !subtree ? ctx.plugins.extraArtifacts(principal) : [],
    ]);
    if (stamp) generation = stamp.generation;
    const listedIds = new Set(rows.map((row) => row.id));
    const missing = extra.filter((id) => !listedIds.has(id));
    if (missing.length > 0) {
      for (const row of (await ctx.catalog.getArtifacts(missing)).values()) rows.push({ ...row, shared: true }); // a plugin shares it
    }
  }
  const out: Array<{ row: ArtifactRow; role: ArtifactRole; pinned: boolean; shared: boolean; folderId: string | null }> = [];
  for (const { shared, folderId: filedIn, ...row } of rows) {
    const folder = filedIn ? folderRole(filedIn) : null;
    if (subtree && (!filedIn || !subtree.has(filedIn) || !folder?.role)) continue;
    // Shared through a link the person opened (decision 20): only while that link still works.
    const userLinks = listed.guests.filter((guest) => guest.artifactId === row.id).map((guest) => guest.linkId);
    const links = userLinks.length > 0 ? listed.links.filter((link) => link.artifactId === row.id) : [];
    const hostRole = effectiveRole(principal, row, listed.grants, ctx.config, { links, userLinks, now, folder });
    if (!options.trashed && row.trashedAt !== null) continue;
    const role = access ? await access.pluginRole(principal, row, hostRole ?? null, generation) : hostRole;
    if (!role) continue;
    out.push({ row, role, pinned: listed.pins.has(row.id), shared, folderId: folder?.role ? filedIn! : null });
  }
  if (rows.length > listed.rows.length) out.sort((a, b) => (a.row.updatedAt < b.row.updatedAt ? 1 : a.row.updatedAt > b.row.updatedAt ? -1 : 0));
  return out;
}

/** Registers the Library routes. */
export function libraryRoutes(router: Router<AppCtx>): void {
  router.get('/api/open-artifacts.artifacts', async (request, ctx) => {
    const { auth, person } = await signedIn(request, ctx);
    const params = new URL(request.url).searchParams;
    const [folder, ...extra] = params.getAll('folder');
    if (folder !== undefined) {
      if (extra.length || !FOLDER_ID.test(folder)) throw invalid('Provide one folder id (folder=fld_...).');
      if (params.getAll('trashed').includes('1')) throw invalid('A folder filter cannot be used with trashed=1.');
    }
    const trashed = params.get('trashed') === '1';
    const query = { id: person.id, email: person.email ?? null, emailVerified: person.emailVerified === true, ...(person.groups ? { groups: person.groups } : {}) };
    const listed = await artifactsWithRoles(ctx, principalRef(auth.principal), query, { trashed, folder });
    // Which design systems are defaults is read only for a list that holds one, so other lists cost what they did.
    const defaults = listed.some(({ row }) => row.type === DESIGN_SYSTEM_TYPE) ? await designDefaultsOf(ctx, person) : undefined;
    const artifacts = listed.map(({ row, role, pinned, shared, folderId }) => artifactView(ctx, row, role, { pinned, shared, folderId, ...(defaults ? { defaults } : {}) }));
    const headers = auth.setCookie ? { 'set-cookie': auth.setCookie } : undefined;
    return json({ artifacts }, headers ? { headers } : {});
  });

  router.get('/api/open-artifacts.artifact', async (request, ctx) => {
    const id = new URL(request.url).searchParams.get('id') ?? '';
    const { access, principal } = await reach(request, ctx, id);
    // Read at the same time (one round trip on D1, not three).
    const [view, requests, agent] = await Promise.all([
      artifactViewFor(ctx, access.artifact, access.role, personOf(principal)),
      // Where what its pages sent to the owner's agent stands: the Ask pane follows its own requests by id.
      mayAsk(access.role, access.artifact) ? ctx.catalog.requestsOf(id) : [],
      cloudAgent(ctx, access.artifact.ownerUser),
    ]);
    const detail: ArtifactDetail = {
      // The folder's size is the platform's; the catalog does not keep it.
      ...view, bytes: 0, agent,
      permissions: { ask: mayAsk(access.role, access.artifact), export: mayExport(access.role, access.artifact) },
      ...(requests.length ? { requests } : {}),
    };
    return json(detail);
  });

  router.get('/api/open-artifacts.artifacts.boot', async (request, ctx) => {
    const id = new URL(request.url).searchParams.get('id') ?? '';
    const { access } = await reach(request, ctx, id);
    return json(await shellBoot(ctx, access.artifact, access.principal, access.role));
  });

  router.post('/api/open-artifacts.artifacts.update', async (request, ctx) => {
    const body = await bodyWithId<UpdateArtifactRequest>(request);
    const { access, principal } = await reach(request, ctx, body.id);
    const person = personOf(principal);
    if (body.title !== undefined) await renameArtifact(ctx, access.artifact, principal, access.role, body.title);
    if (body.pinned !== undefined) {
      if (typeof body.pinned !== 'boolean') throw invalid('pinned is true or false.');
      if (!person) throw refused('Sign in to pin an artifact.');
      await ctx.catalog.setPinned(person.id, access.artifact.id, body.pinned);
    }
    const row = (await ctx.catalog.getArtifact(access.artifact.id)) ?? access.artifact;
    return json(await artifactViewFor(ctx, row, access.role, person));
  });

  router.get(`/api/open-artifacts.${LIBRARY_ROUTES.designSystemsDefault}`, async (request, ctx) => {
    const { person } = await signedIn(request, ctx);
    const { you, site } = await designDefaultsOf(ctx, person);
    const answer: DesignSystemDefaultResponse = { you, site };
    return json(answer, { headers: { 'cache-control': 'no-store' } });
  });

  // A person's own default (any design system they can open), or the site's (its admins', of one everyone can open).
  router.post(`/api/open-artifacts.${LIBRARY_ROUTES.designSystemsDefault}`, async (request, ctx) => {
    const body = await bodyWithId<DesignSystemDefaultRequest>(request);
    if (body.level !== 'you' && body.level !== 'site') throw invalid("level is 'you' or 'site'.");
    if (typeof body.on !== 'boolean') throw invalid('on is true or false.');
    const { access, principal } = await reach(request, ctx, body.id);
    if (principal.kind !== 'user') throw refused('Only a person signed in to the site chooses a default design system.');
    const row = access.artifact;
    if (row.type !== DESIGN_SYSTEM_TYPE) throw httpError(DESIGN_SYSTEM_ERRORS.invalid, 'Only a design system can be a default design system.', { status: 400 });
    const before = await designDefaultsOf(ctx, principal);
    let was: string | null;
    if (body.level === 'you') {
      was = before.you;
      if (body.on) await ctx.catalog.setPersonalDesignSystem(principal.id, row.id);
      else if (was === row.id) await ctx.catalog.setPersonalDesignSystem(principal.id, null);
    } else {
      if (principal.siteRole !== 'admin') throw refused("Only the site's admins choose its default design system.");
      was = before.site;
      if (body.on && !openToEveryone(row, ctx.config)) {
        throw httpError(DESIGN_SYSTEM_ERRORS.notEveryone, 'The default design system must be one everyone on the site can open.', {
          status: 409,
          fix: 'Duplicate it, share the copy with everyone on the site, and make the copy the default.',
        });
      }
      if (body.on) await ctx.catalog.setSiteDesignSystem(row.id);
      else if (was === row.id) await ctx.catalog.setSiteDesignSystem(null);
    }
    const now = await designDefaultsOf(ctx, principal);
    const changed = now[body.level] !== was;
    if (changed) {
      await ctx.catalog.appendAudit({ actorKind: 'user', actorId: principal.id, artifactId: row.id, action: 'design_system.default', detail: { level: body.level, on: body.on, was } });
      // The lists that mark a default show the change.
      for (const id of new Set([row.id, ...(was ? [was] : [])])) ctx.events.emit('artifact-changed', { id });
    }
    const answer: DesignSystemDefaultResponse = { you: now.you, site: now.site };
    return json(answer);
  });

  router.post('/api/open-artifacts.artifacts.delete', async (request, ctx) => {
    const body = await bodyWithId<{ id: string }>(request);
    const { access, principal } = await reach(request, ctx, body.id);
    if (access.role !== 'owner' || principal.kind !== 'user') throw refused('Only its owner deletes an artifact.');
    await guards.delete(ctx, principal, access.artifact, { permanent: false });
    await ctx.catalog.trashArtifact(access.artifact.id);
    await ctx.catalog.appendAudit({ actorKind: 'user', actorId: principal.id, artifactId: access.artifact.id, action: 'artifact.trash' });
    await ctx.refreshAccess(access.artifact.id);
    ctx.events.emit('artifact-changed', { id: access.artifact.id });
    ctx.events.emit('access-changed', { id: access.artifact.id });
    emitEvent(ctx, 'artifact.trashed', eventBase(access.artifact, principal));
    // In the trash, not gone: the folder stays (there is no folder path to show on a host).
    return json({ deleted: access.artifact.id, folderKept: '' });
  });

  router.post('/api/open-artifacts.artifacts.restore', async (request, ctx) => {
    const body = await bodyWithId<{ id: string }>(request);
    const seen = await visit(request, ctx, body.id);
    // The owner still has a trashed artifact (and nobody else does).
    if (!seen.access || seen.access.role !== 'owner' || seen.principal.kind !== 'user') throw noArtifact(seen.principal);
    await ctx.catalog.restoreArtifact(seen.access.artifact.id);
    await ctx.catalog.appendAudit({ actorKind: 'user', actorId: seen.principal.id, artifactId: seen.access.artifact.id, action: 'artifact.restore' });
    await ctx.refreshAccess(seen.access.artifact.id);
    ctx.events.emit('artifact-changed', { id: seen.access.artifact.id });
    ctx.events.emit('access-changed', { id: seen.access.artifact.id });
    emitEvent(ctx, 'artifact.restored', eventBase(seen.access.artifact, seen.principal));
    const row = (await ctx.catalog.getArtifact(seen.access.artifact.id)) ?? seen.access.artifact;
    return json(await artifactViewFor(ctx, row, 'owner', seen.principal));
  });

  router.post('/api/open-artifacts.artifacts.purge', async (request, ctx) => {
    const body = await bodyWithId<{ id: string }>(request);
    const seen = await visit(request, ctx, body.id);
    // Only the owner, and only from the trash: deleting for good is the second step.
    if (!seen.access || seen.access.role !== 'owner' || seen.principal.kind !== 'user') throw noArtifact(seen.principal);
    if (seen.access.artifact.trashedAt === null) throw httpError('conflict', 'Move the artifact to the trash before deleting it for good.', { status: 409 });
    if (!ctx.removeArtifact) throw httpError('unsupported', 'This host cannot delete artifacts for good.', { status: 501 });
    const id = seen.access.artifact.id;
    await guards.delete(ctx, seen.principal, seen.access.artifact, { permanent: true });
    await purgeArtifact(ctx.catalog, (artifactId) => ctx.removeArtifact!(artifactId), { id, actor: { kind: 'user', id: seen.principal.id }, reason: 'owner' });
    // The object or folder is gone: forget cached answers rather than asking it to refresh.
    ctx.access.invalidate(id);
    ctx.events.emit('artifact-changed', { id });
    ctx.events.emit('access-changed', { id });
    emitEvent(ctx, 'artifact.deleted', { ...eventBase(seen.access.artifact, seen.principal), reason: 'owner' });
    return json({ purged: id });
  });

  router.get('/api/open-artifacts.artifact.archive', async (request, ctx) => {
    const id = new URL(request.url).searchParams.get('id') ?? '';
    const { access, principal } = await reach(request, ctx, id);
    if (!mayExport(access.role, access.artifact)) throw refused('The owner does not let viewers download this artifact.');
    await guards.export(ctx, principal, access.artifact, { format: 'zip' });
    return ctx.archive(access.artifact.id, request.method === 'HEAD' ? 'HEAD' : 'GET');
  });

  router.post('/api/open-artifacts.artifacts.import', async (request, ctx) => {
    const { auth, person } = await signedIn(request, ctx);
    const type = (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (type !== ARCHIVE_CONTENT_TYPE && type !== 'application/x-zip-compressed') {
      throw httpError('invalid_argument', 'Send the artifact archive (the Shell\'s "Download .zip") as Content-Type: application/zip.', { status: 415 });
    }
    const bytes = await readBody(request, ctx.importMaxBytes ?? IMPORT_MAX_BYTES);
    if (bytes.byteLength === 0) throw invalid('The archive is empty.');
    await guards.import(ctx, auth.principal, { type: null, bytes: bytes.byteLength, via: 'library' });
    const id = newArtifactId(ctx.now());
    const imported = await ctx.importArchive(id, bytes);
    if (!ctx.typeInfo(imported.type)) throw httpError('unsupported', `The ${imported.type} type is not installed on this host.`, { status: 400 });
    const title = imported.title.trim().slice(0, MAX_TITLE) || 'Untitled';
    if (ctx.plugins) {
      // Now the type is known: a guard may still refuse it, and the unpacked folder goes with the refusal.
      try {
        await guards.create(ctx, auth.principal, { type: imported.type, title, via: 'import' });
      } catch (error) {
        await Promise.resolve(ctx.removeArtifact?.(id)).catch(() => undefined);
        throw error;
      }
    }
    const row = await ctx.catalog.createArtifact({ id, type: imported.type, title, ownerUser: person.id });
    if (new URL(request.url).searchParams.get('useDefaultFolder') === '1') await fileInDefaultFolder(ctx, ctx, person, row, 'site');
    await ctx.catalog.appendAudit({ actorKind: 'user', actorId: person.id, artifactId: id, action: 'artifact.import', detail: { type: imported.type, bytes: bytes.byteLength } });
    ctx.events.emit('artifact-changed', { id });
    emitEvent(ctx, 'artifact.created', { ...eventBase(row, auth.principal), via: 'import' });
    return json(await artifactViewFor(ctx, row, 'owner', person), { status: 201 });
  });

  router.post('/api/open-artifacts.artifacts.ask', async (request, ctx) => {
    const body = await bodyWithId<AskRequest>(request);
    const { access, principal } = await reach(request, ctx, body.id);
    if (!mayAsk(access.role, access.artifact)) throw refused(access.role === 'editor' ? 'The owner does not let editors ask their agent.' : 'Only its owner and editors ask the agent.');
    const text = askRequestText(body.text);
    const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 80) : undefined;
    await guards.ask(ctx, principal, access.artifact, { text, ...(label ? { label } : {}) });
    const sentAt = ctx.now().toISOString();
    const requestItem: WakeRequestItem = { id: randomId('ask', 8), text, sentAt, ...(label ? { label } : {}) };
    const person = personOf(principal);
    const from = { name: person?.name ?? 'Guest', role: access.role };
    emitEvent(ctx, 'agent.requested', { ...eventBase(access.artifact, principal), owner: access.artifact.ownerUser, text, ...(label ? { label } : {}) });
    if (ctx.plugins) {
      // A plugin with `wake.deliver` may hand the request on itself (a chat bot, a queue): then no outbox entry.
      const owner = await ctx.catalog.getUser(access.artifact.ownerUser);
      const delivered = owner
        ? await ctx.plugins.deliverWake({ artifact: access.artifact, owner: userInfo(owner), payload: { kind: 'wake', requests: [{ ...requestItem, sentAt }] }, from: { ...from, ...(person ? { userId: person.id } : {}) } })
        : false;
      if (delivered) {
        const answer: CloudAskAnswer = { via: 'link', status: 'delivered', id: requestItem.id };
        return json(answer);
      }
    }
    await ctx.catalog.appendOutbox({
      artifactId: access.artifact.id,
      toUser: access.artifact.ownerUser,
      kind: 'wake',
      // The Ask pane sends only what the person typed: all of it is their own words (`wake.request.parts`).
      payload: { requests: [{ ...requestItem, userText: text }], from },
    });
    ctx.events.emit('outbox', { userId: access.artifact.ownerUser });
    // Kept in the outbox either way; a connected computer is told at once (the outbox event above reaches its stream).
    const online = await Promise.resolve(ctx.linkOnline?.(access.artifact.ownerUser) ?? false).catch(() => false);
    const answer: CloudAskAnswer = { via: 'link', status: online ? 'delivered' : 'inbox', id: requestItem.id };
    return json(answer);
  });
}
