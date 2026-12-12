import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { BROWSER_ASSETS, LOCAL_FILES } from '../src/server/asset-manifest.js';
import { buildLocal, stageLocalFiles } from '../scripts/build-local.js';
import { twitchClientId } from '../src/shared/app-config.js';
import { saveSetting } from './browser-support.js';

async function output(t) {
  const folder = await mkdtemp(join(tmpdir(), 'pokome-local-build-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return { folder, destination: pathToFileURL(folder + '/') };
}

test('local asset staging packages the backend and empty user folders without copying user files', async t => {
  const { folder, destination } = await output(t);
  await stageLocalFiles(destination);
  assert.deepEqual((await readdir(folder)).sort(), ['app', 'customization', 'data']);
  const app = join(folder, 'app');
  assert.deepEqual((await readdir(app)).sort(), [...new Set(LOCAL_FILES.map(file => file.split('/')[0]))].sort());
  for (const directory of ['src', 'src/browser', 'src/server', 'src/shared']) {
    const prefix = directory + '/';
    const entries = LOCAL_FILES.filter(file => file.startsWith(prefix)).map(file => file.slice(prefix.length).split('/')[0]);
    assert.deepEqual((await readdir(join(app, directory))).sort(), [...new Set(entries)].sort());
  }
  assert.deepEqual((await readdir(join(folder, 'customization'))).sort(), ['images', 'styles']);
  assert.deepEqual(await readdir(join(folder, 'customization', 'images')), []);
  assert.deepEqual(await readdir(join(folder, 'customization', 'styles')), []);
  assert.deepEqual(await readdir(join(folder, 'data')), []);
  assert.ok(LOCAL_FILES.includes('src/server/local-customization.js'));
  assert.ok(LOCAL_FILES.includes('DISCLAIMER.md'));
  assert.ok(LOCAL_FILES.includes('src/shared/stage-templates.js'));
  assert.ok(!BROWSER_ASSETS.includes('src/server/youtube.js'));
  assert.ok(BROWSER_ASSETS.includes('src/browser/customization.js'));
  assert.ok(!BROWSER_ASSETS.includes('src/server/local-customization.js'));
  assert.ok(LOCAL_FILES.every(file => !file.startsWith('customization/')));
  assert.ok(LOCAL_FILES.every(file => !file.startsWith('data/')));
  for (const file of ['index.html', 'src/shared/app-config.js', 'src/browser/kick.js', 'src/server/youtube.js']) {
    assert.deepEqual(await readFile(join(app, file)), await readFile(new URL('../' + file, import.meta.url)));
  }
  const stagedConfig = await import(pathToFileURL(join(app, 'src/shared/app-config.js')));
  assert.equal(stagedConfig.twitchClientId, twitchClientId);
  for (const file of ['auth-storage.js', 'twitch-auth.js']) {
    assert.ok(LOCAL_FILES.includes(`src/server/${file}`));
    assert.ok(!BROWSER_ASSETS.includes(`src/server/${file}`));
  }
  assert.deepEqual(stagedConfig.enabledPlatforms.toSorted(), ['kick', 'twitch', 'youtube']);
  for (const file of ['style.css', 'src/shared/theme.js', 'src/shared/studio.js', 'speech-background.svg']) assert.deepEqual(await readFile(new URL('../' + file, import.meta.url)), await readFile(join(app, file)), file);
});

test('portable server keeps settings and user styles beside the launcher regardless of the working directory', { timeout: 20000 }, async t => {
  const { folder, destination } = await output(t);
  await stageLocalFiles(destination);
  await writeFile(join(folder, 'customization/styles/sample.css'), '/* sample */');
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  const child = spawn(process.execPath, [join(folder, 'app/server.js'), '--portable'], {
    cwd: tmpdir(), env: { ...process.env, PORT: String(port) }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  try {
    await Promise.race([once(child.stdout, 'data', { signal: t.signal }), closed.then(() => { throw new Error(errors || 'Server stopped'); })]);
    const base = `http://127.0.0.1:${port}`;
    assert.equal((await fetch(base)).status, 200);
    await saveSetting(base, 'historyLimit', 42);
    const saved = JSON.parse(await readFile(join(folder, 'data/settings.json'), 'utf8'));
    assert.equal(saved.settings.historyLimit, 42);
    const styles = await (await fetch(`${base}/api/customizations`)).json();
    assert.ok(styles.styles.some(style => style.name === 'sample.css'));
    assert.ok(!(await readdir(join(folder, 'app'))).some(entry => ['data', 'customization'].includes(entry)));
  } finally {
    child.kill();
    await closed;
  }
});

test('rebuilding preserves the destination customization directory, including unsupported user files', async t => {
  const { folder, destination } = await output(t);
  await stageLocalFiles(destination);
  await writeFile(join(folder, 'customization', 'styles', 'my-design.css'), '.pokome-workspace { color: red; }');
  await writeFile(join(folder, 'customization', 'images', 'notes.txt'), 'Keep my original notes');
  await writeFile(join(folder, 'customization', 'README.txt'), 'My folder notes');
  await writeFile(join(folder, 'data', 'settings.json'), '{"private":"Keep my settings"}');
  await writeFile(join(folder, 'data', 'notes.txt'), 'Keep my private notes');
  await stageLocalFiles(destination);
  assert.equal(await readFile(join(folder, 'customization', 'styles', 'my-design.css'), 'utf8'), '.pokome-workspace { color: red; }');
  assert.equal(await readFile(join(folder, 'customization', 'images', 'notes.txt'), 'utf8'), 'Keep my original notes');
  assert.equal(await readFile(join(folder, 'customization', 'README.txt'), 'utf8'), 'My folder notes');
  assert.equal(await readFile(join(folder, 'data', 'settings.json'), 'utf8'), '{"private":"Keep my settings"}');
  assert.equal(await readFile(join(folder, 'data', 'notes.txt'), 'utf8'), 'Keep my private notes');
  await writeFile(join(folder, 'app', 'src', 'browser', 'private.env'), 'Keep private');
  await assert.rejects(stageLocalFiles(destination), /空の出力先/);
  assert.equal(await readFile(join(folder, 'app', 'src', 'browser', 'private.env'), 'utf8'), 'Keep private');
  assert.equal(await readFile(join(folder, 'customization', 'README.txt'), 'utf8'), 'My folder notes');
});

test('staging refuses an app directory that links outside the build', async t => {
  const { folder, destination } = await output(t);
  const outside = await output(t);
  await symlink(outside.folder, join(folder, 'app'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(stageLocalFiles(destination));
  assert.deepEqual(await readdir(outside.folder), []);
});

test('staging rejects an unexpected output or symlinked customization root', async t => {
  const { folder, destination } = await output(t);
  await writeFile(join(folder, 'private.env'), 'Keep private');
  await assert.rejects(stageLocalFiles(destination), /空の出力先/);
  await rm(join(folder, 'private.env'));
  const outside = await mkdtemp(join(tmpdir(), 'pokome-local-build-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  try { await symlink(outside, join(folder, 'customization'), 'dir'); } catch (error) {
    if (error.code === 'EPERM') { t.skip('This Windows account cannot create symbolic links'); return; }
    throw error;
  }
  await assert.rejects(stageLocalFiles(destination));
  assert.deepEqual(await readdir(outside), []);
});

test('packaging still requires Windows while shared staging remains portable', { skip: process.platform === 'win32' }, async t => {
  const { folder, destination } = await output(t);
  await assert.rejects(buildLocal(destination), /Windows/);
  assert.deepEqual(await readdir(folder), []);
});

test('JavaScript checking excludes customization and private data files', async () => {
  const checker = await readFile(new URL('../scripts/check-js.js', import.meta.url), 'utf8');
  assert.match(checker, /'customization'/);
  assert.match(checker, /'data'/);
  const ignored = await readFile(new URL('../.gitignore', import.meta.url), 'utf8');
  assert.match(ignored, /^customization\/$/m);
  assert.match(ignored, /^data\/$/m);
});
