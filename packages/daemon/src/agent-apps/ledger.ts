/**
 * `<home>/agent-plugins/installs.json`: what the `agents` command installed, so the list knows its own work (a skill
 * copy in a project folder is found only here) and whoever reads it later knows when and how.
 *
 *   { "version": 1,
 *     "apps":   { "<app>": { "version", "method", "path", "at", "resource"? } },
 *     "skills": [ { "path", "form", "scope", "version", "at", "cli"?, "project"?, "links"? } ] }
 *
 * Read by the list (a missing or broken file is an empty one); written only by an action. Actions may run side by side
 * (Desktop runs one per app or folder at once), so a change holds `installs.json.lock` while it reads, changes and
 * writes the file, and none of them loses another's record.
 */

import { readFileSync } from 'node:fs';
import { whenFree } from '@openartifactsai/protocol';
import { withFileLock } from '../file-lock.ts';
import { agentInstallsOf, writeJson } from '../paths.ts';
import type { AgentMethod, SkillInstall } from './contract.ts';
import type { AgentsContext } from './context.ts';
import { readJsonFile, record, text } from './files.ts';

/**
 * One app's record. `resource`: an app that keeps the plugin on its own servers (Doubao Work's personal plugin, uploaded
 * with Doubao's command line): its id there and the version the app gave that upload (Doubao's own, `1.0.3`).
 */
export interface LedgerApp {
  version: string;
  method: AgentMethod;
  path: string;
  at: string;
  resource?: { id: string; version: string };
}

/**
 * One skill copy's record (`cli`: the command a light copy's SKILL.md runs; `project`: a project copy's project;
 * `links`: the project's other skills folders, `/`-separated, whose `open-artifacts` is a link to the copy).
 */
export interface LedgerSkill {
  path: string;
  form: SkillInstall['form'];
  scope: SkillInstall['scope'];
  version: string;
  at: string;
  cli?: string;
  project?: string;
  links?: string[];
}

/** The file. */
export interface Ledger {
  version: 1;
  apps: Record<string, LedgerApp>;
  skills: LedgerSkill[];
}

/** The ledger (an empty one when there is none). */
export const readLedger = (ctx: AgentsContext): Ledger => ledgerOf(readJsonFile(agentInstallsOf(ctx.home)));

/**
 * The ledger to change. A file that refuses to be read is no empty one (what is written over it would lose every other
 * record): it is read again while another program holds it, and then the change fails.
 */
function ledgerToChange(file: string): Ledger {
  const source = whenFree(() => {
    try {
      return readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw error;
    }
  });
  try {
    return ledgerOf(JSON.parse(source));
  } catch {
    return ledgerOf(null);
  }
}

function ledgerOf(json: unknown): Ledger {
  const value = record(json);
  const apps: Record<string, LedgerApp> = {};
  for (const [id, entry] of Object.entries(record(value?.apps) ?? {})) {
    const app = record(entry);
    const path = text(app?.path);
    if (!app || !path) continue;
    const resource = record(app.resource);
    const resourceId = text(resource?.id);
    apps[id] = {
      version: text(app.version) ?? '',
      method: (text(app.method) ?? 'cli') as AgentMethod,
      path,
      at: text(app.at) ?? '',
      ...(resourceId ? { resource: { id: resourceId, version: text(resource?.version) ?? '' } } : {}),
    };
  }
  const skills: LedgerSkill[] = [];
  for (const entry of Array.isArray(value?.skills) ? value.skills : []) {
    const skill = record(entry);
    const path = text(skill?.path);
    if (!skill || !path) continue;
    const links = Array.isArray(skill.links) ? skill.links.map(text).filter((link): link is string => !!link) : [];
    skills.push({
      path,
      form: skill.form === 'light' ? 'light' : 'full',
      scope: skill.scope === 'project' ? 'project' : 'global',
      version: text(skill.version) ?? '',
      at: text(skill.at) ?? '',
      ...(text(skill.cli) ? { cli: text(skill.cli)! } : {}),
      ...(text(skill.project) ? { project: text(skill.project)! } : {}),
      ...(links.length ? { links } : {}),
    });
  }
  return { version: 1, apps, skills };
}

/** Changes the ledger and writes it, holding its lock. */
export function updateLedger(ctx: AgentsContext, change: (ledger: Ledger) => void): void {
  const file = agentInstallsOf(ctx.home);
  withLedgerLock(file, () => {
    const ledger = ledgerToChange(file);
    change(ledger);
    whenFree(() => writeJson(file, ledger));
  });
}

/** Runs `run` holding `<file>.lock` (`file-lock.ts`). */
export const withLedgerLock = <T>(file: string, run: () => T): T => withFileLock(file, run);
