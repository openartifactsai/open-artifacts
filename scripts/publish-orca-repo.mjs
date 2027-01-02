#!/usr/bin/env node
/**
 * Publishes the built Orca plugin (`dist/plugins/orca`) to the repository Orca installs it from (default
 * `openartifactsai/open-artifacts-orca`), whose root is the plugin folder. `orca plugin install openartifactsai/open-artifacts-orca` takes
 * the newest `vX.Y.Z` tag there, so each release commits the build and tags it `v<version>`.
 *
 *   node scripts/publish-orca-repo.mjs [--version x.y.z] [--build] [--dry-run] [--repo owner/name] [--branch main]
 *                                      [--from <dir>] [--remote <git url>]
 *
 * The version (`--version`, a leading `v` allowed; default the manifest's) must be the one in `orca-plugin.json`:
 * a tag that names another version would install a plugin that says it is something else. Every file of the
 * repository but `.git` is replaced by the build; Orca's own `.orca/` (left by `orca plugin dev load`) is not copied.
 * A tag that is already there is left as it is.
 *
 * Authentication (first match wins):
 *   1. `ORCA_PLUGIN_DEPLOY_KEY`: an SSH private key installed as a write-enabled deploy key on the repository.
 *   2. `ORCA_PLUGIN_REPO_TOKEN`: a GitHub token with Contents: Read and write on the repository.
 *   3. Local git or GitHub CLI credentials.
 * `--remote` (any git URL, used by the tests) takes the place of the GitHub address.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (name) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : undefined;
};
const log = (line) => console.log(`publish-orca-repo: ${line}`);

const targetRepo = arg('repo') || process.env.ORCA_PLUGIN_REPO || 'openartifactsai/open-artifacts-orca';
const branch = arg('branch') || 'main';
const dryRun = args.includes('--dry-run');
const pluginDir = resolve(arg('from') || join(repoRoot, 'dist', 'plugins', 'orca'));
const deployKey = process.env.ORCA_PLUGIN_DEPLOY_KEY || '';
const token = process.env.ORCA_PLUGIN_REPO_TOKEN || '';
const remoteUrl =
  arg('remote') ||
  (deployKey
    ? `git@github.com:${targetRepo}.git`
    : token
      ? `https://x-access-token:${token}@github.com/${targetRepo}.git`
      : `https://github.com/${targetRepo}.git`);

if (args.includes('--build') || !existsSync(join(pluginDir, 'orca-plugin.json'))) {
  if (arg('from')) throw new Error(`no built plugin in ${pluginDir}`);
  log('building dist/plugins/orca...');
  const run = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'build-plugins.mjs'), '--only', 'orca', '--no-skill'], { stdio: 'inherit' });
  if (run.status !== 0) throw new Error('build-plugins.mjs failed');
}
for (const file of ['orca-plugin.json', 'dist/main.mjs', 'dist/page/index.html', 'dist/page/page.js']) {
  if (!existsSync(join(pluginDir, file))) throw new Error(`missing plugin file: ${join(pluginDir, file)}`);
}

const manifest = JSON.parse(readFileSync(join(pluginDir, 'orca-plugin.json'), 'utf8'));
const version = (arg('version') || manifest.version || '').replace(/^v/, '');
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`not a version: ${version || '(none)'}`);
if (manifest.version !== version) {
  throw new Error(`orca-plugin.json says ${manifest.version}, the release is ${version}: raise the manifest's version first`);
}
const tag = `v${version}`;

const scratch = mkdtempSync(join(tmpdir(), 'open-artifacts-orca-'));
const work = join(scratch, 'repo');
const env = { ...process.env };
const hide = (text) => (token ? String(text).replaceAll(token, '***') : String(text));
const git = (gitArgs, cwd, { allowFailure = false } = {}) => {
  const run = spawnSync('git', gitArgs, { cwd, env, encoding: 'utf8' });
  if (run.status !== 0 && !allowFailure) {
    throw new Error(`git ${hide(gitArgs.join(' '))} failed (exit ${run.status}): ${hide((run.stderr || run.stdout || '').trim())}`);
  }
  return run;
};

try {
  if (deployKey && !arg('remote')) {
    const key = join(scratch, 'deploy_key');
    writeFileSync(key, deployKey.endsWith('\n') ? deployKey : `${deployKey}\n`, { mode: 0o600 });
    env.GIT_SSH_COMMAND = `ssh -i "${key}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="${join(scratch, 'known_hosts')}"`;
  }

  log(`preparing ${arg('remote') ? remoteUrl : targetRepo} (${branch}) for ${tag}...`);
  const heads = git(['ls-remote', '--heads', remoteUrl, branch], scratch, { allowFailure: true });
  if (heads.status === 0 && heads.stdout.trim()) {
    git(['clone', '--depth', '1', '--branch', branch, remoteUrl, work], scratch);
  } else {
    git(['init', '-b', branch, work], scratch);
    git(['remote', 'add', 'origin', remoteUrl], work);
  }

  for (const entry of readdirSync(work)) if (entry !== '.git') rmSync(join(work, entry), { recursive: true, force: true });
  cpSync(pluginDir, work, { recursive: true, filter: (source) => !/[\\/]\.orca$/.test(source) && !/[\\/]node_modules$/.test(source) });

  git(['add', '-A'], work);
  const status = git(['status', '--porcelain'], work).stdout.trim();
  const changed = status ? status.split('\n').length : 0;
  if (dryRun) {
    if (status) console.log(status);
    log(`dry run: ${changed} changed path(s) for ${tag}, nothing pushed`);
  } else {
    if (!git(['config', 'user.name'], work, { allowFailure: true }).stdout.trim()) {
      git(['config', 'user.name', 'github-actions[bot]'], work);
      git(['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com'], work);
    }
    if (changed > 0) {
      git(['commit', '-q', '-m', `Release ${tag}`], work);
      git(['push', 'origin', branch], work);
      log(`pushed Release ${tag} (${changed} path(s)) to ${branch}`);
    } else {
      log(`no file changes for ${tag}`);
    }
    if (git(['ls-remote', '--tags', 'origin', `refs/tags/${tag}`], work, { allowFailure: true }).stdout.trim()) {
      log(`tag ${tag} is already there`);
    } else {
      git(['tag', '-a', tag, '-m', `Release ${tag}`], work);
      git(['push', 'origin', tag], work);
      log(`pushed tag ${tag}`);
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
