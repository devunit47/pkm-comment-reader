import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { safeDirectory } from '../src/server/local-customization.js';
import { buildLocal } from './build-local.js';
import { verifyWindows } from './verify-windows.js';

const output = fileURLToPath(new URL('../dist-windows/', import.meta.url));

export async function packageWindows(tag, destination = output) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || process.version !== 'v24.19.0') {
    throw new Error('同梱ライセンスに対応するWindows x64版のNode.js 24.19.0を使用してください。');
  }
  if (tag !== undefined && !/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag)) throw new Error('バージョンタグが不正です。');
  const version = tag ?? 'local-' + new Date().toISOString().replace(/\D/g, '');
  const name = `pokome-reader-${version}-windows-x64.zip`;
  const work = await mkdtemp(join(tmpdir(), 'pokome-package-'));
  try {
    // Never archive a local build: it can contain the user's credentials and images.
    const build = join(work, 'build'), check = join(work, '起動 確認'), zip = join(work, name);
    await buildLocal(pathToFileURL(build + sep));
    const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      [AppContext]::SetSwitch('Switch.System.IO.Compression.ZipFile.UseBackslash', $false)
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      [IO.Compression.ZipFile]::CreateFromDirectory($env:READER_BUILD, $env:READER_ZIP)
      [IO.Compression.ZipFile]::ExtractToDirectory($env:READER_ZIP, $env:READER_CHECK)
    `], { windowsHide: true, env: { ...process.env, READER_BUILD: build, READER_ZIP: zip, READER_CHECK: check } });
    await verifyWindows(check);
    const digest = createHash('sha256').update(await readFile(zip)).digest('hex');
    await safeDirectory(destination, true);
    const archive = join(destination, name);
    await copyFile(zip, archive, constants.COPYFILE_EXCL);
    await writeFile(archive + '.sha256', `${digest}  ${name}\n`, { flag: 'wx' });
    return archive;
  } finally {
    await rm(work, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const archive = await packageWindows(process.argv[2]);
  console.log(`Windows版の起動を確認しました。\n${archive}\n${archive}.sha256`);
}
