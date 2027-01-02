// scripts/publish-orca-repo.mjs against a local bare repository: commit, tag, a second run, and a version mismatch.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, test } from 'node:test';

const SCRIPT = fileURLToPath(new URL('./publish-orca-repo.mjs', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'publish-orca-test-'));
after(() => rmSync(root, { recursive: true, force: true }));

const git = (args, cwd) => {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
};
const identity = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
const publish = (from, remote, ...extra) =>
  spawnSync(process.execPath, [SCRIPT, '--from', from, '--remote', remote, ...extra], {
    encoding: 'utf8',
    env: { ...process.env, ...identity, ORCA_PLUGIN_DEPLOY_KEY: '', ORCA_PLUGIN_REPO_TOKEN: '' },
  });

function plugin(name, version) {
  const dir = join(root, name);
  mkdirSync(join(dir, 'dist'), { recursive: true });
  mkdirSync(join(dir, '.orca', 'types'), { recursive: true });
  writeFileSync(join(dir, 'orca-plugin.json'), JSON.stringify({ id: 'open-artifacts', version }));
  writeFileSync(join(dir, 'dist', 'main.mjs'), `export const version = '${version}';\n`);
  // The page on the left rail.
  mkdirSync(join(dir, 'dist', 'page'), { recursive: true });
  writeFileSync(join(dir, 'dist', 'page', 'index.html'), '<!doctype html>\n');
  writeFileSync(join(dir, 'dist', 'page', 'page.js'), '// the page\n');
  writeFileSync(join(dir, '.orca', 'types', 'orca.d.ts'), '// left by orca plugin dev load\n');
  return dir;
}

test('commits the build, tags it, and leaves out .orca; a second run changes nothing', () => {
  const bare = join(root, 'repo.git');
  git(['init', '-q', '--bare', '-b', 'main', bare], root);
  const remote = pathToFileURL(bare).href;
  const from = plugin('one', '1.2.3');

  const first = publish(from, remote, '--version', 'v1.2.3');
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /pushed tag v1\.2\.3/);
  assert.deepEqual(git(['ls-tree', '-r', '--name-only', 'v1.2.3'], bare).split('\n').sort(), ['dist/main.mjs', 'dist/page/index.html', 'dist/page/page.js', 'orca-plugin.json']);

  const again = publish(from, remote, '--version', '1.2.3');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /no file changes/);
  assert.match(again.stdout, /already there/);
  assert.equal(git(['rev-list', '--count', 'main'], bare), '1');

  const next = publish(plugin('two', '1.3.0'), remote);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(git(['show', 'v1.3.0:dist/main.mjs'], bare), "export const version = '1.3.0';");
  assert.equal(git(['rev-list', '--count', 'main'], bare), '2');
});

test('a release whose version is not the manifest\'s is refused before anything is pushed', () => {
  const bare = join(root, 'other.git');
  git(['init', '-q', '--bare', '-b', 'main', bare], root);
  const run = publish(plugin('three', '0.9.0'), pathToFileURL(bare).href, '--version', 'v1.0.0');
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /orca-plugin\.json says 0\.9\.0, the release is 1\.0\.0/);
  assert.equal(git(['tag'], bare), '');
});

test('--dry-run says what would change and pushes nothing', () => {
  const bare = join(root, 'dry.git');
  git(['init', '-q', '--bare', '-b', 'main', bare], root);
  const run = publish(plugin('four', '2.0.0'), pathToFileURL(bare).href, '--dry-run');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /dry run: 4 changed path\(s\) for v2\.0\.0/);
  assert.equal(git(['tag'], bare), '');
});

test('a build without the library page is refused before anything is pushed', () => {
  const bare = join(root, 'pageless.git');
  git(['init', '-q', '--bare', '-b', 'main', bare], root);
  const from = plugin('five', '2.1.0');
  rmSync(join(from, 'dist', 'page', 'page.js'));
  const run = publish(from, pathToFileURL(bare).href);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /missing plugin file: .*page\.js/);
  assert.equal(git(['tag'], bare), '');
});
