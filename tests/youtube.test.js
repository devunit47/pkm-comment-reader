import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from '../server.js';
import { temporaryDataDirectory } from './browser-support.js';
import { normalizeConnections } from '../src/shared/connections.js';

const videoId = 'aB_cdEF0123';
const scope = 'https://www.googleapis.com/auth/youtube.readonly';

async function fixture(t, { configured = true, intercept, ...options } = {}) {
  const dataDirectory = await temporaryDataDirectory(), calls = [];
  if (configured) await writeFile(join(dataDirectory, 'google-client.json'), JSON.stringify({ installed: {
    client_id: 'testing.apps.googleusercontent.com', client_secret: 'fixture-secret', token_uri: 'https://invalid.example/',
  } }));
  const server = createServer({ authPlatform: 'linux', ...options, dataDirectory, customizationDirectory: await temporaryDataDirectory(),
    fetchImpl: async (url, init) => {
      const { hostname, pathname, searchParams } = new URL(url);
      calls.push({ hostname, pathname, searchParams, form: new URLSearchParams(init.body), init });
      const result = await intercept?.(calls.at(-1));
      if (result) return result;
      if (pathname === '/token') return Response.json({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', token_type: 'Bearer', scope, expires_in: 3600 });
      if (pathname === '/revoke') return new Response('');
      if (pathname.endsWith('/channels')) return Response.json({ items: [{ id: 'owner', snippet: { title: '配信者' } }] });
      if (pathname.endsWith('/liveBroadcasts')) return Response.json({ items: [{ id: videoId, snippet: { title: '今日の枠', channelId: 'owner', liveChatId: 'room' }, status: { lifeCycleStatus: 'live' } }] });
      if (pathname.endsWith('/videos')) return Response.json({ items: [{ liveStreamingDetails: { activeLiveChatId: 'room' } }] });
      if (pathname.endsWith('/liveChat/messages')) return Response.json({ nextPageToken: 'next', pollingIntervalMillis: 18000, items: [
        { id: 'one', snippet: { type: 'textMessageEvent', displayMessage: 'こんばんは', publishedAt: '2026-01-01T03:00:00Z' }, authorDetails: { displayName: 'みかん', channelId: 'viewer' } },
        { id: 'two', snippet: { type: 'tombstone' } }, { id: 'three', snippet: { type: 'textMessageEvent', displayMessage: {} } },
      ] });
      throw new Error('unexpected request');
    } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (path, body, origin = base) => fetch(base + path, { method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', Origin: origin, 'Sec-Fetch-Site': 'same-origin' } });
  const auth = action => post('/api/auth/youtube', { action });
  const get = path => fetch(base + path);
  const begin = async () => {
    const link = new URL((await (await auth('start')).json()).url);
    return get('/auth/callback/youtube?code=login&state=' + link.searchParams.get('state'));
  };
  return { base, calls, post, auth, get, begin, dataDirectory };
}

test('YouTube video IDs retain case and other URLs cannot become stored connections', () => {
  assert.equal(normalizeConnections({ youtube: videoId }).youtube, videoId);
  assert.equal(normalizeConnections({ youtube: 'https://invalid.example/' }).youtube, '');
});

test('Google login is disabled without local configuration and the client file is never served', async t => {
  const { auth, get, calls } = await fixture(t, { configured: false });
  assert.equal((await (await get('/api/auth/youtube')).json()).status, 'unconfigured');
  assert.equal((await auth('start')).status, 503);
  assert.equal(calls.length, 0);
});

test('YouTube authorizes once with PKCE, guards requests, lists streams, reads chat and signs out privately', async t => {
  const { base, calls, post, auth, get } = await fixture(t);
  assert.equal((await get('/data/google-client.json')).status, 404);
  assert.equal((await post('/api/auth/youtube', { action: 'start' }, 'https://evil.example')).status, 403);
  assert.equal((await post('/api/youtube/chat', { videoId })).status, 401);
  const start = await auth('start');
  assert.equal(start.status, 200);
  const link = new URL((await start.json()).url), params = link.searchParams;
  assert.equal(link.origin, 'https://accounts.google.com');
  assert.equal(params.get('scope'), scope);
  assert.equal(params.get('redirect_uri'), base + '/auth/callback/youtube');
  assert.equal(params.get('code_challenge_method'), 'S256');
  assert.ok(params.get('state').length >= 32);
  assert.equal((await get('/auth/callback/youtube?state=fake&code=bad')).status, 400);
  assert.equal(calls.length, 0);
  const redirect = '/auth/callback/youtube?code=fixture-code&state=' + params.get('state');
  assert.equal((await get(redirect)).status, 200);
  assert.equal((await get(redirect)).status, 400);
  assert.equal(calls[0].hostname, 'oauth2.googleapis.com');
  const verifier = calls[0].form.get('code_verifier');
  assert.equal(createHash('sha256').update(verifier).digest('base64url'), params.get('code_challenge'));
  assert.equal(calls[0].form.get('client_secret'), 'fixture-secret');
  const state = await (await get('/api/auth/youtube')).json();
  assert.equal(state.status, 'signed-in');
  const broadcasts = await (await get('/api/youtube/broadcasts')).json();
  assert.equal(broadcasts.items[0].id, videoId);
  assert.equal(broadcasts.items[0].title, '今日の枠');
  assert.equal((await post('/api/youtube/chat', { videoId: '../no' })).status, 400);
  const chat = await (await post('/api/youtube/chat', { videoId })).json();
  assert.equal(chat.messages.length, 1);
  assert.equal(chat.messages[0].text, 'こんばんは');
  assert.equal(chat.messages[0].user, 'みかん');
  assert.deepEqual(chat.removed, ['two']);
  assert.equal(chat.interval, 18000);
  assert.equal(chat.pageToken, 'next');
  assert.equal(calls.at(-1).searchParams.get('liveChatId'), 'room');
  for (const request of calls.slice(1)) {
    assert.equal(request.hostname, 'youtube.googleapis.com');
    assert.equal(new Headers(request.init.headers).get('authorization'), 'Bearer fixture-access');
  }
  assert.doesNotMatch(JSON.stringify([link, state, broadcasts, chat, await (await get('/api/settings')).json()]), /fixture-|code_verifier|access_token|refresh_token/);
  assert.equal((await auth('logout')).status, 200);
  assert.equal(calls.at(-1).pathname, '/revoke');
  assert.equal((await get('/api/youtube/broadcasts')).status, 401);
});

test('cancelling an in-progress Google sign-in also removes a credential being saved on Windows', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { auth, get, begin, dataDirectory } = await fixture(t, {
    authPlatform: 'win32', authProtect: async value => { entered.resolve(); await release.promise; return value; }, authUnprotect: async value => value,
  });
  const login = begin();
  await entered.promise;
  let acknowledged = false;
  const cancel = auth('cancel').then(result => { acknowledged = true; return result; });
  try {
    for (let i = 0; i < 20; i++) {
      if ((await (await get('/api/auth/youtube')).json()).status !== 'pending') break;
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(acknowledged, false, 'cancellation waits for the in-progress write and its cleanup');
  } finally { release.resolve(); }
  assert.equal((await cancel).status, 200);
  assert.notEqual((await login).status, 200);
  assert.equal((await (await get('/api/auth/youtube')).json()).status, 'signed-out');
  await assert.rejects(access(join(dataDirectory, 'auth/youtube.json')), { code: 'ENOENT' });
});

test('simultaneous YouTube reads share one refresh and a rejected refresh clears the session', async t => {
  let tokens = 0, reject = false;
  const { get, begin, calls } = await fixture(t, { intercept({ pathname, form, init }) {
    if (pathname === '/token' && form.get('grant_type') === 'refresh_token') {
      tokens++;
      assert.equal(form.get('refresh_token'), 'fixture-refresh');
      return reject ? Response.json({ error: 'invalid_grant' }, { status: 400 })
        : Response.json({ access_token: 'new-access', expires_in: 3600, scope });
    }
    if (pathname.endsWith('/liveBroadcasts') && (reject || new Headers(init.headers).get('Authorization') !== 'Bearer new-access'))
      return Response.json({}, { status: 401 });
  } });
  assert.equal((await begin()).status, 200);
  const results = await Promise.all([get('/api/youtube/broadcasts'), get('/api/youtube/broadcasts')]);
  assert.deepEqual(results.map(result => result.status), [200, 200]);
  assert.equal(tokens, 1);
  reject = true;
  assert.equal((await get('/api/youtube/broadcasts')).status, 401);
  assert.equal(tokens, 2);
  assert.equal((await (await get('/api/auth/youtube')).json()).status, 'signed-out');
  assert.equal(calls.at(-1).hostname, 'oauth2.googleapis.com');
});

test('a late refresh after logout never restores a YouTube login', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { auth, get, begin } = await fixture(t, { intercept: async ({ pathname, form }) => {
    if (pathname.endsWith('/liveBroadcasts')) return Response.json({}, { status: 401 });
    if (form.get('grant_type') === 'refresh_token') { entered.resolve(); await release.promise; }
  } });
  assert.equal((await begin()).status, 200);
  const list = get('/api/youtube/broadcasts');
  await entered.promise;
  try { assert.equal((await auth('logout')).status, 200); } finally { release.resolve(); }
  assert.equal((await list).status, 401);
  assert.equal((await (await get('/api/auth/youtube')).json()).status, 'signed-out');
});

test('YouTube rejects mixed-channel lists, rate limits and transport errors without disclosing tokens or losing login', async t => {
  let mode = 'mixed';
  const { begin, get, post } = await fixture(t, { intercept({ pathname, searchParams }) {
    if (pathname.endsWith('/liveBroadcasts')) {
      if (mode === 'error') throw new Error('fixture-token');
      if (mode === 'quota') return Response.json({ error: { errors: [{ reason: 'quotaExceeded' }] } }, { status: 403 });
      if (searchParams.get('broadcastStatus') === 'upcoming') return Response.json({ items: [] });
      if (searchParams.get('pageToken') === 'after') return Response.json({ items: [{ id: 'otherPage01', snippet: { channelId: 'owner' } }] });
      return Response.json({ nextPageToken: 'after', items: [{ id: videoId, snippet: { channelId: 'owner' } },
        { id: 'otherPage02', snippet: { channelId: 'other' } }] });
    }
    if (pathname.endsWith('/liveChat/messages')) return Response.json({ items: [
      { id: 'ban', snippet: { type: 'userBannedEvent', userBannedDetails: { bannedUserDetails: { channelId: 'abc' } } } },
    ], offlineAt: '2026-10-12', nextPageToken: 'ignored' });
  } });
  assert.equal((await begin()).status, 200);
  const list = await (await get('/api/youtube/broadcasts')).json();
  assert.deepEqual(list.items.map(item => item.id), [videoId, 'otherPage01']);
  for (const [key, code] of [['error', 502], ['quota', 429]]) {
    mode = key;
    const response = await get('/api/youtube/broadcasts');
    assert.equal(response.status, code);
    assert.doesNotMatch(await response.text(), /fixture/);
  }
  const chat = await (await post('/api/youtube/chat', { chatId: 'abc', pageToken: 'next' })).json();
  assert.deepEqual(chat.banned, ['abc']);
  assert.equal(chat.pageToken, '');
  assert.equal((await (await get('/api/auth/youtube')).json()).status, 'signed-in');
});

test('a stale retry rejection cannot clear a newer valid YouTube session', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let count = 0, holdFirstRetry = true;
  const { get, begin } = await fixture(t, { intercept: async ({ pathname, form, init }) => {
    if (form.get('grant_type') === 'refresh_token') return Response.json({ access_token: 'refreshed-' + (++count), expires_in: 3600, scope });
    if (!pathname.endsWith('/liveBroadcasts')) return;
    const bearer = new Headers(init.headers).get('authorization');
    if (bearer === 'Bearer refreshed-2') return;
    if (bearer === 'Bearer refreshed-1' && holdFirstRetry) {
      holdFirstRetry = false;
      entered.resolve();
      await release.promise;
    }
    return Response.json({}, { status: 401 });
  } });
  assert.equal((await begin()).status, 200);
  const initial = await (await get('/api/auth/youtube')).json();
  const stale = get('/api/youtube/broadcasts');
  await entered.promise;
  try { assert.equal((await get('/api/youtube/broadcasts')).status, 200); } finally { release.resolve(); }
  assert.equal((await stale).status, 401);
  const current = await (await get('/api/auth/youtube')).json();
  assert.equal(current.status, 'signed-in');
  assert.ok(current.sessionId && current.sessionId === initial.sessionId);
});

test('the public YouTube session identifier is different on the next sign-in, even for the same channel', async t => {
  const { get, begin, auth } = await fixture(t);
  assert.equal((await begin()).status, 200);
  const before = await (await get('/api/auth/youtube')).json();
  await auth('logout');
  assert.equal((await begin()).status, 200);
  const after = await (await get('/api/auth/youtube')).json();
  assert.notEqual(after.sessionId, before.sessionId);
  assert.doesNotMatch(JSON.stringify([before, after]), /fixture|token|owner/);
});
