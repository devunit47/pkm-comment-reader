import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LOCAL_FILES } from '../src/server/asset-manifest.js';
import { ensureCustomizationDirectories, safeDirectory } from '../src/server/local-customization.js';

export const launcher = 'ぽこめ Reader.exe';
const defaultDestination = new URL('../dist-local/', import.meta.url);

// Check each parent before descending, including the app directory on a rebuild.
export async function stageLocalFiles(destination = defaultDestination) {
  const directories = ['app', 'app/src', 'app/src/browser', 'app/src/server', 'app/src/shared'];
  const folders = new Set([...directories, 'customization', 'data']);
  const files = new Set([...LOCAL_FILES.map(file => 'app/' + file), 'app/node.exe', 'app/node-LICENSE.txt', launcher, 'Readme.txt']);
  await mkdir(destination, { recursive: true });
  for (const directory of ['', ...directories]) {
    const prefix = directory ? directory + '/' : '';
    const folder = new URL(prefix, destination);
    await safeDirectory(folder, true);
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = prefix + entry.name;
      if (entry.isSymbolicLink() || !(entry.isFile() ? files.has(path) : entry.isDirectory() && folders.has(path))) {
        throw new Error('空の出力先を使用してください。');
      }
    }
  }
  // Preserve user folders on rebuilds. Only the files on the manifest come from source.
  await ensureCustomizationDirectories(new URL('customization/', destination));
  await safeDirectory(new URL('data/', destination), true);
  for (const file of LOCAL_FILES) await copyFile(new URL('../' + file, import.meta.url), new URL('app/' + file, destination));
}

async function compileLauncher(destination) {
  const compiler = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const work = await mkdtemp(join(tmpdir(), 'pokome-compiler-'));
  try {
    // ICO can embed the existing PNG directly, without an image conversion tool.
    const png = await readFile(new URL('../pokome.png', import.meta.url));
    const header = Buffer.alloc(22);
    header.writeUInt16LE(1, 2);
    header.writeUInt16LE(1, 4);
    header.writeUInt8(png.readUInt32BE(16) % 256, 6);
    header.writeUInt8(png.readUInt32BE(20) % 256, 7);
    header.writeUInt16LE(1, 10);
    header.writeUInt16LE(32, 12);
    header.writeUInt32LE(png.length, 14);
    header.writeUInt32LE(header.length, 18);
    await writeFile(join(work, 'reader.ico'), Buffer.concat([header, png]));
    execFileSync(compiler, [
      '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001',
      '/win32icon:reader.ico', '/out:' + launcher, fileURLToPath(new URL('launcher.cs', import.meta.url)),
    ], { cwd: work, windowsHide: true, stdio: 'inherit' });
    await copyFile(join(work, launcher), new URL(launcher, destination));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export async function buildLocal(destination = defaultDestination) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Windows x64上でWindows配布版を作成してください。');
  await stageLocalFiles(destination);
  await compileLauncher(destination);
  const runtimePath = new URL('app/node.exe', destination);
  const runtime = await readFile(process.execPath);
  const existing = await readFile(runtimePath).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!existing?.equals(runtime)) await writeFile(runtimePath, runtime);
  await copyFile(new URL('../NODE-LICENSE.txt', import.meta.url), new URL('app/node-LICENSE.txt', destination));
  await copyFile(new URL('windows-readme.txt', import.meta.url), new URL('Readme.txt', destination));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await buildLocal();
  console.log('Windows版を dist-local/ に作成しました。');
}
