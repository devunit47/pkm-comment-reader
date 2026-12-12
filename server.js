import { DEVELOPMENT_ASSETS } from './src/server/asset-manifest.js';
import { twitchClientId as defaultTwitchClientId } from './src/shared/app-config.js';
import { createTwitchAuthHandler } from './src/server/twitch-auth.js';
import { handleLocalSpeech } from './src/server/local-speech.js';
import { createLocalCustomizationHandler, DEFAULT_CUSTOMIZATION_DIRECTORY } from './src/server/local-customization.js';
import { createDesignStorage } from './src/server/design-storage.js';
import { createSettingsStorage, DEFAULT_DATA_DIRECTORY } from './src/server/settings-storage.js';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createYouTube } from './src/server/youtube.js';
const files = Object.fromEntries(DEVELOPMENT_ASSETS.map(file => [file === 'index.html' ? '/' : '/' + file, file]));
const types = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml', png: 'image/png', md: 'text/plain; charset=utf-8' };

export function createServer({ fetchImpl = globalThis.fetch, customizationDirectory = DEFAULT_CUSTOMIZATION_DIRECTORY, dataDirectory = DEFAULT_DATA_DIRECTORY, twitchClientId = defaultTwitchClientId, authClock, authPlatform, authProtect, authUnprotect } = {}) {
  const handleLocalCustomization = createLocalCustomizationHandler(customizationDirectory);
  const design = createDesignStorage(resolve(customizationDirectory instanceof URL ? fileURLToPath(customizationDirectory) : customizationDirectory));
  const settings = createSettingsStorage(dataDirectory);
  const auth = createTwitchAuthHandler(dataDirectory, { clientId: twitchClientId, fetchImpl, clock: authClock, platform: authPlatform, protect: authProtect, unprotect: authUnprotect });
  const youtube = createYouTube(dataDirectory, { fetchImpl, platform: authPlatform, protect: authProtect, unprotect: authUnprotect, changed: settings.youtubeChanged });
  const unsubscribeAuth = auth.subscribe(state => settings.authChanged(state));
  const server = http.createServer(async (req, res) => {
    res.setHeader('Permissions-Policy', 'camera=(), microphone=()');
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400); res.end('Bad request'); return; }
    if (url.pathname === '/api/auth/youtube' || url.pathname.startsWith('/api/youtube/') || url.pathname === '/auth/callback/youtube') {
      await youtube.handle(req, res, url); return;
    }
    if (url.pathname === '/api/auth/twitch' || url.pathname.startsWith('/api/auth/twitch/')) { await auth.handle(req, res, url); return; }
    if (url.pathname === '/api/twitch/badges') { await auth.handleBadges(req, res, url); return; }
    if (url.pathname === '/api/customizations' || url.pathname.startsWith('/api/customizations/')) { await handleLocalCustomization(req, res, url); return; }
    if (url.pathname.startsWith('/api/design/')) { await design.handle(req, res, url); return; }
    if (url.pathname === '/api/settings' || url.pathname.startsWith('/api/settings/')) { await settings.handle(req, res, url); return; }
    if (url.pathname.startsWith('/api/speech/')) { await handleLocalSpeech(req, res, url, fetchImpl); return; }
    if (req.method !== 'GET') { res.writeHead(405, { Allow: 'GET' }); res.end(); return; }
    const file = Object.hasOwn(files, url.pathname) ? files[url.pathname] : null;
    if (!file) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    try {
      const content = await readFile(new URL(file, import.meta.url));
      res.writeHead(200, { 'Content-Type': types[file.split('.').pop()] });
      res.end(content);
    } catch (error) {
      res.writeHead(error.code === 'ENOENT' ? 404 : 500);
      res.end(error.code === 'ENOENT' ? 'Not found' : 'Unable to load file');
    }
  });
  // Open event streams would otherwise keep close() waiting forever.
  const close = server.close.bind(server);
  server.close = callback => {
    unsubscribeAuth();
    design.closeEvents();
    settings.closeEvents();
    const stopped = Promise.all([auth.close(), youtube.close()]);
    const result = close(error => {
      stopped.then(() => callback?.(error), () => callback?.(error || new Error('Unable to close authentication storage')));
    });
    server.closeIdleConnections();
    return result;
  };
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 5173);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer from 1 to 65535');
  // The portable app lives one level below the user's writable folders.
  const options = process.argv[2] === '--portable' ? {
    dataDirectory: new URL('../data/', import.meta.url),
    customizationDirectory: new URL('../customization/', import.meta.url),
  } : {};
  createServer(options).listen(port, '127.0.0.1', () => console.log(`Open http://localhost:${port}`));
}
