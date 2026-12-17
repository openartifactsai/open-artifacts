/**
 * The models an agent app's command line takes, for Settings → Models (`models.catalog`): its profile's `listModels`
 * run once in an empty temporary folder, with the same small environment as a round, and the answer kept a day. A list
 * that cannot be read is no error the person has to fix: they type a model's name instead.
 */

import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HarnessGenerate, HarnessModelListOutput, ModelCatalogEntry } from '@openartifactsai/protocol';
import { HARNESS_MODEL } from '@openartifactsai/model-gateway';
import { removeRunFolder, runCli } from './process.ts';
import { childEnv, cliProgram, stderrTail } from './provider.ts';

/** How long a list is kept, ms. */
export const MODEL_CATALOG_KEEP_MS = 24 * 60 * 60 * 1000;
/** How long the list command may take, ms. */
export const MODEL_CATALOG_TIMEOUT_MS = 20_000;
/** Most models kept from one list. */
export const MODEL_CATALOG_MAX = 2000;
const MAX_OUTPUT = 4 * 1024 * 1024;

// eslint-disable-next-line no-control-regex
const ESCAPES = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** A model id as a list prints it: what `--model` is given, so it follows the same rule ({@link HARNESS_MODEL}). */
function entry(id: string, label?: string): ModelCatalogEntry | null {
  const clean = id.trim();
  if (!HARNESS_MODEL.test(clean) || /\s/.test(clean)) return null;
  const name = label?.trim();
  return { id: clean, ...(name && name !== clean ? { label: name.slice(0, 120) } : {}) };
}

/** `id - Label`, or `id`: one line. */
function lineEntry(line: string): ModelCatalogEntry | null {
  const at = line.indexOf(' - ');
  return at > 0 ? entry(line.slice(0, at), line.slice(at + 3)) : entry(line);
}

/** Cursor's `--list-models`: `id - Label` lines after "Available models", up to the first blank line after them; "(current, default)" taken off the label. */
function cursorModels(text: string): ModelCatalogEntry[] {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^available models/i.test(line.trim()));
  const out: ModelCatalogEntry[] = [];
  for (const line of lines.slice(start + 1)) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (out.length) break;
      continue;
    }
    const found = lineEntry(trimmed.replace(/\s*\((?:current|default)(?:,\s*(?:current|default))*\)\s*$/i, ''));
    if (found) out.push(found);
  }
  return out;
}

/** `copilot help config`: the quoted values under the `model` setting, up to the next setting. */
function copilotModels(text: string): ModelCatalogEntry[] {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^\s*`model`:/.test(line));
  if (start < 0) return [];
  const out: ModelCatalogEntry[] = [];
  for (const line of lines.slice(start + 1)) {
    const value = /^\s*-\s*"([^"]+)"\s*$/.exec(line);
    if (value) {
      const found = entry(value[1]!);
      if (found) out.push(found);
      continue;
    }
    if (/^\s*`[^`]+`:/.test(line)) break;
  }
  return out;
}

/** `codex debug models`: its JSON catalog (`{models: [{slug, display_name, visibility}]}`); models it hides are left out. */
function codexModels(text: string): ModelCatalogEntry[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(Math.max(0, text.indexOf('{'))));
  } catch {
    return [];
  }
  const list = Array.isArray(raw) ? raw : (raw as { models?: unknown } | null)?.models;
  if (!Array.isArray(list)) return [];
  const out: ModelCatalogEntry[] = [];
  for (const model of list) {
    if (typeof model !== 'object' || model === null) continue;
    const { slug, display_name: label, visibility } = model as Record<string, unknown>;
    if (typeof slug !== 'string' || visibility === 'hide') continue;
    const found = entry(slug, typeof label === 'string' ? label : undefined);
    if (found) out.push(found);
  }
  return out;
}

/** The models a list command's output names, each once, in its order. */
export function parseModelList(output: HarnessModelListOutput, text: string): ModelCatalogEntry[] {
  const clean = text.replace(ESCAPES, '');
  const found =
    output === 'cursor-models'
      ? cursorModels(clean)
      : output === 'copilot-help-config'
        ? copilotModels(clean)
        : output === 'codex-models'
          ? codexModels(clean)
          : clean.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#')).flatMap((line) => lineEntry(line) ?? []);
  const seen = new Set<string>();
  const out: ModelCatalogEntry[] = [];
  for (const model of found) {
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    out.push(model);
    if (out.length >= MODEL_CATALOG_MAX) break;
  }
  return out;
}

/** One list as read. */
export interface ModelCatalogResult {
  models: ModelCatalogEntry[];
  at: string;
  error?: string;
}

/** {@link ModelCatalog}'s options. */
export interface ModelCatalogOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  tmpRoot?: string;
  timeoutMs?: number;
  now?: () => number;
}

/** The lists, by harness, kept {@link MODEL_CATALOG_KEEP_MS}; a list being read is shared by who asks meanwhile. */
export class ModelCatalog {
  readonly #options: ModelCatalogOptions;
  readonly #kept = new Map<string, { result: ModelCatalogResult; read: number }>();
  readonly #reading = new Map<string, Promise<ModelCatalogResult>>();

  constructor(options: ModelCatalogOptions = {}) {
    this.#options = options;
  }

  /** The list of `harness`'s command line; `refresh` reads it again. */
  async get(harness: string, generate: HarnessGenerate, refresh = false): Promise<ModelCatalogResult> {
    const now = this.#options.now ?? Date.now;
    const kept = this.#kept.get(harness);
    // A list that failed is read again on the next ask: the person may have signed in meanwhile.
    if (!refresh && kept && !kept.result.error && now() - kept.read < MODEL_CATALOG_KEEP_MS) return kept.result;
    const running = this.#reading.get(harness);
    if (running) return running;
    const reading = this.#read(generate).then((result) => {
      this.#kept.set(harness, { result, read: now() });
      return result;
    });
    this.#reading.set(harness, reading);
    try {
      return await reading;
    } finally {
      this.#reading.delete(harness);
    }
  }

  async #read(generate: HarnessGenerate): Promise<ModelCatalogResult> {
    const at = new Date((this.#options.now ?? Date.now)()).toISOString();
    const list = generate.listModels;
    if (!list) return { models: [], at, error: 'This command line cannot list its models.' };
    const program = cliProgram(generate, this.#options.home ? { home: this.#options.home } : {});
    if (!program) return { models: [], at, error: 'Its command line was not found on this computer.' };
    const dir = realpathSync(mkdtempSync(join(this.#options.tmpRoot ?? tmpdir(), 'open-artifacts-models-')));
    const chunks: Buffer[] = [];
    try {
      const outcome = await runCli({
        command: program.command,
        args: [...program.args, ...list.args],
        cwd: dir,
        env: childEnv(generate, this.#options.env),
        signal: new AbortController().signal,
        timeoutMs: this.#options.timeoutMs ?? MODEL_CATALOG_TIMEOUT_MS,
        maxStdoutBytes: MAX_OUTPUT,
        maxStderrBytes: 16 * 1024,
        killGraceMs: 1_000,
        onStdout: (chunk) => void chunks.push(Buffer.from(chunk)),
      });
      const models = parseModelList(list.output, Buffer.concat(chunks).toString('utf8'));
      if (models.length) return { models, at };
      const said = stderrTail(outcome.stderr);
      const why =
        outcome.reason === 'timeout'
          ? 'Listing its models took too long.'
          : outcome.reason === 'spawn_error'
            ? 'Its command line did not start.'
            : `It listed no models${said ? `: ${said}` : '.'}`;
      return { models: [], at, error: why };
    } finally {
      await removeRunFolder(dir);
    }
  }
}
