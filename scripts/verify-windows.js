import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { launcher } from './build-local.js';

const run = promisify(execFile);

// Run on a fresh, unpacked copy only. Never probe a user's normal port or data.
export async function verifyWindows(folder) {
  const app = join(folder, 'app');
  assert.deepEqual((await readdir(folder)).sort(), ['Readme.txt', 'app', 'customization', 'data', launcher].sort());
  assert.deepEqual(await readdir(join(folder, 'data')), []);
  assert.deepEqual((await readdir(join(folder, 'customization'), { recursive: true })).sort(), ['images', 'styles']);
  for (const module of ['shared/connections', 'browser/kick', 'browser/youtube', 'server/youtube']) {
    assert.ok((await readFile(join(app, 'src', module + '.js'))).length);
  }
  const runtime = await run(join(app, 'node.exe'), ['--version'], { windowsHide: true });
  assert.equal(runtime.stdout.trim(), process.version);
  let closeDelay = 0;
  const start = async port => {
    const command = run(join(folder, launcher), ['--no-browser'], {
      env: { ...process.env, PORT: String(port) }, windowsHide: true, timeout: 20000,
    });
    // execFile can time out with a successful exit code if a descendant holds a pipe.
    let exited;
    command.child.once('exit', () => { exited = performance.now(); });
    const { stdout } = await command;
    closeDelay = Math.max(closeDelay, performance.now() - exited);
    return stdout.trim();
  };
  await assert.rejects(start(65536), { code: 2 });
  const other = createServer((req, res) => {
    res.writeHead(302, { Location: '/' });
    res.end('ぽこめ Reader');
  });
  await new Promise((resolve, reject) => other.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = other.address();
  try {
    await assert.rejects(start(port), { code: 3 });
  } finally {
    await new Promise(resolve => other.close(resolve));
  }
  const pid = await start(port);
  assert.match(pid, /^[1-9]\d*$/);
  try {
    assert.equal(await start(port), '0', 'Reopening must reuse the running server');
    assert.ok(closeDelay < 2000, 'Launcher output must close while the server is still running');
    const response = await fetch(`http://127.0.0.1:${port}/`, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), await readFile(join(app, 'index.html'), 'utf8'));
  } finally {
    process.kill(Number(pid));
  }
}
