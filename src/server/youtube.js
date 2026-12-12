import { createHash, randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuthStorage } from './auth-storage.js';
import { failure, guardDirectory, readAllowed, readBody, readStable, writeAllowed } from './storage-utils.js';
import { validChannel } from '../shared/connections.js';

const scope = 'https://www.googleapis.com/auth/youtube.readonly';
const random = () => randomBytes(32).toString('base64url');
const text = (value, limit = 200) => typeof value === 'string' ? value.slice(0, limit) : '';
const loginRequired = () => failure(401, 'Googleでログインし直してください。');
const unavailable = () => failure(502, 'YouTubeと通信できません。しばらくしてからやり直してください。');

async function readClient(directory) {
  const root = resolve(directory instanceof URL ? fileURLToPath(directory) : directory);
  try {
    const check = await guardDirectory(dirname(root), root);
    const { bytes } = await readStable(join(root, 'google-client.json'), 65536);
    await check();
    const client = JSON.parse(bytes.toString('utf8')).installed;
    if (!/^[a-z0-9_-]{1,256}\.apps\.googleusercontent\.com$/i.test(client?.client_id)) return null;
    // Never use endpoints or redirect URIs supplied in a local client file.
    return { client_id: client.client_id, ...(client.client_secret ? { client_secret: text(client.client_secret, 512) } : {}) };
  } catch { return null; }
}

function chatPage(data, chatId) {
  const messages = [], removed = [], banned = [];
  for (const item of data.items || []) {
    const id = text(item?.id, 512), snippet = item?.snippet, author = item?.authorDetails;
    if (!id || !snippet) continue;
    if (snippet.type === 'tombstone') { removed.push(id); continue; }
    if (snippet.type === 'userBannedEvent') {
      const userId = text(snippet.userBannedDetails?.bannedUserDetails?.channelId);
      if (userId) banned.push(userId);
      continue;
    }
    if (!['textMessageEvent', 'superChatEvent', 'memberMilestoneChatEvent'].includes(snippet.type)) continue;
    const user = text(author?.displayName);
    const body = text(snippet.textMessageDetails?.messageText ?? snippet.superChatDetails?.userComment ??
      snippet.memberMilestoneChatDetails?.userComment ?? snippet.displayMessage, 2000);
    if (user && body) messages.push({ id, user, text: body, login: text(author.channelId), owner: author.isChatOwner === true,
      createdAt: text(snippet.publishedAt, 64) });
  }
  return { messages, removed, banned, chatId, pageToken: data.offlineAt ? '' : text(data.nextPageToken, 4096),
    interval: Number.isSafeInteger(data.pollingIntervalMillis) ? Math.max(6000, data.pollingIntervalMillis) : 10000 };
}

// OAuth state and credentials never enter settings, previews or the output protocol.
export function createYouTube(directory, { fetchImpl, platform, protect, unprotect, changed }) {
  const storage = createAuthStorage(directory, { platform, protect, unprotect });
  const closing = new AbortController();
  let client, session, pending, refreshing, signingOut = false, revision = 'default', generation = 0, problem = '';
  let queue = Promise.resolve();
  const serialize = task => {
    const run = queue.then(task);
    queue = run.catch(() => {});
    return run;
  };
  const load = async (force = false) => {
    const saved = await storage.load('youtube');
    if (!force && revision === saved.revision && !problem) return;
    revision = saved.revision;
    session = saved.value?.clientId === client?.client_id ? saved.value : null;
    problem = saved.unreadable ? '保存した認証情報を読めません。ログインし直してください。' : '';
    generation++;
    pending = null;
    changed();
  };
  const ready = readClient(directory).then(async value => {
    client = value;
    if (!client || closing.signal.aborted) return;
    storage.subscribe('youtube', rev => {
      if (rev !== revision) serialize(load).catch(() => { problem = '認証情報を読み込めません。'; changed(); });
    });
    await serialize(load);
  }).catch(() => { problem = '認証情報を読み込めません。'; });

  function status() {
    if (!client) return { status: 'unconfigured' };
    if (signingOut) return { status: 'signing-out' };
    if (pending && pending.expires > Date.now()) return { status: 'pending' };
    return session ? { status: 'signed-in', displayName: text(session.displayName), sessionId: text(session.sessionId) } : { status: 'signed-out', error: problem };
  }
  const ensure = epoch => {
    if (epoch !== generation || closing.signal.aborted || signingOut) throw loginRequired();
  };
  function persist(next, epoch) {
    return serialize(async () => {
      if (generation !== epoch || closing.signal.aborted) throw loginRequired();
      const options = { expectedRevision: revision };
      const saved = next ? await storage.save('youtube', next, options) : await storage.remove('youtube', options);
      revision = saved.revision;
      if (generation !== epoch) {
        // Cancel may arrive while DPAPI is already writing the first token.
        if (next && !session) {
          const cleared = await storage.remove('youtube', { expectedRevision: revision });
          revision = cleared.revision;
        }
        throw loginRequired();
      }
      session = next;
      problem = '';
    });
  }

  async function request(url, init) {
    try {
      const response = await fetchImpl(url, { ...init, signal: AbortSignal.any([closing.signal, AbortSignal.timeout(12000)]), redirect: 'error' });
      const data = await response.json();
      if (response.ok) return data;
      const reason = data?.error?.errors?.[0]?.reason;
      if (response.status === 401 || data?.error === 'invalid_grant') throw loginRequired();
      if (reason === 'liveChatEnded') throw failure(410, '配信が終了しました。');
      if (reason === 'liveChatDisabled') throw failure(403, 'この配信のチャットは無効です。');
      if (response.status === 429 || ['quotaExceeded', 'dailyLimitExceeded', 'rateLimitExceeded'].includes(reason))
        throw failure(429, 'YouTube APIの利用上限に達しました。時間をおいて再接続してください。');
      if (response.status === 403) throw failure(403, 'YouTubeの閲覧権限とAPIの有効化を確認してください。');
      if (response.status === 400) throw failure(400, 'Googleの認証設定または接続先を確認してください。');
    } catch (error) {
      if (error.status) throw error;
    }
    throw unavailable();
  }
  async function token(form) {
    const result = await request('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ ...client, ...form }) });
    if (!text(result.access_token) || !Number.isFinite(result.expires_in) || result.expires_in <= 0 ||
        (result.scope && !result.scope.split(' ').includes(scope))) throw loginRequired();
    return { access: result.access_token, expires: Date.now() + result.expires_in * 1000,
      ...(text(result.refresh_token) ? { refresh: result.refresh_token } : {}) };
  }
  const query = (method, params, access) => request('https://youtube.googleapis.com/youtube/v3/' + method + '?' + new URLSearchParams(params),
    { headers: { Authorization: 'Bearer ' + access } });

  function start(port) {
    if (!client) throw failure(503, 'data/google-client.json にデスクトップ用の設定を置いて再起動してください。');
    if (session || signingOut) throw failure(409, '先にログアウトしてください。');
    if (pending?.expires > Date.now()) throw failure(409, 'ログイン中です。別の画面で開始した場合は先に取り消してください。');
    const verifier = random(), state = random(), redirect = 'http://127.0.0.1:' + port + '/auth/callback/youtube';
    pending = { state, verifier, redirect, expires: Date.now() + 600000, epoch: ++generation };
    problem = '';
    changed();
    const params = new URLSearchParams({ client_id: client.client_id, redirect_uri: redirect, scope, state, response_type: 'code',
      access_type: 'offline', prompt: 'consent', code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') });
    return { url: 'https://accounts.google.com/o/oauth2/v2/auth?' + params };
  }
  async function callback(req, url) {
    const auth = pending;
    if (!auth || auth.used || auth.expires <= Date.now() || req.method !== 'GET' ||
        'http://' + req.headers.host + url.pathname !== auth.redirect || url.searchParams.get('state') !== auth.state)
      throw failure(400, '認証の有効期限が切れたか、開始した画面と一致しません。');
    auth.used = true;
    try {
      const code = url.searchParams.get('code');
      if (!code || url.searchParams.has('error')) throw failure(400, 'Googleログインをキャンセルしました。');
      const pair = await token({ code, code_verifier: auth.verifier, redirect_uri: auth.redirect, grant_type: 'authorization_code' });
      ensure(auth.epoch);
      const { items } = await query('channels', { part: 'snippet', mine: true }, pair.access);
      if (!items?.[0]?.id) throw failure(403, 'YouTubeチャンネルを確認してください。');
      // This identifier distinguishes logins after missed notifications. It grants no access.
      auth.saving = persist({ ...pair, clientId: client.client_id, sessionId: random(),
        channelId: text(items[0].id), displayName: text(items[0].snippet?.title) }, auth.epoch);
      await auth.saving;
    } catch (error) {
      if (pending === auth) problem = error.status ? error.message : 'ログインに失敗しました。';
      throw error;
    } finally {
      if (pending === auth) { pending = null; changed(); }
    }
  }

  async function refresh(epoch) {
    ensure(epoch);
    if (refreshing?.epoch === epoch) return refreshing.promise;
    const before = session;
    const promise = (async () => {
      if (!before.refresh) throw loginRequired();
      const pair = await token({ refresh_token: before.refresh, grant_type: 'refresh_token' });
      await persist({ ...before, ...pair }, epoch);
    })();
    refreshing = { epoch, promise };
    try { await promise; } finally { if (refreshing?.promise === promise) refreshing = null; }
  }
  async function api(method, params, epoch) {
    ensure(epoch);
    if (!session) throw loginRequired();
    let used = session;
    try {
      if (session.expires <= Date.now() + 60000) await refresh(epoch);
      ensure(epoch);
      used = session;
      let data;
      try { data = await query(method, params, used.access); }
      catch (error) {
        ensure(epoch);
        if (error.status !== 401) throw error;
        if (session === used) await refresh(epoch);
        ensure(epoch);
        used = session;
        data = await query(method, params, used.access);
      }
      ensure(epoch);
      return data;
    } catch (error) {
      if (error.status === 401 && epoch === generation && session === used) {
        await persist(null, ++generation);
        problem = error.message;
        changed();
      }
      throw error;
    }
  }
  async function cancel() {
    if (!pending) return status();
    const { saving } = pending;
    pending = null;
    generation++;
    if (!saving) { changed(); return status(); }
    signingOut = true;
    changed('signing-out');
    try { await saving; }
    catch (error) {
      // An invalidated write fails with 401 only after its cleanup has succeeded.
      if (error.status !== 401) {
        await serialize(() => load(true));
        throw error;
      }
    } finally { signingOut = false; changed(); }
    return status();
  }
  async function logout() {
    if (signingOut) return status();
    const previous = session;
    pending = null;
    signingOut = true;
    const epoch = ++generation;
    changed('signing-out');
    try {
      await persist(null, epoch);
      if (previous) {
        try {
          await fetchImpl('https://oauth2.googleapis.com/revoke', { method: 'POST', redirect: 'error',
            body: new URLSearchParams({ token: previous.refresh || previous.access }),
            signal: AbortSignal.any([closing.signal, AbortSignal.timeout(8000)]) });
        } catch { /* Local credentials have already been removed. */ }
      }
    } finally { signingOut = false; changed(); }
    return status();
  }
  async function broadcasts() {
    const epoch = generation, items = new Map();
    for (const broadcastStatus of ['active', 'upcoming']) {
      const seen = new Set();
      let pageToken;
      do {
        const params = { part: 'snippet', broadcastStatus, maxResults: 50 };
        if (pageToken) params.pageToken = pageToken;
        const result = await api('liveBroadcasts', params, epoch);
        for (const item of result.items || []) {
          if (validChannel('youtube', item?.id) && item.snippet?.channelId === session.channelId && !items.has(item.id))
            items.set(item.id, { id: item.id, title: text(item.snippet.title), live: broadcastStatus === 'active' });
        }
        pageToken = text(result.nextPageToken, 4096);
        if (seen.has(pageToken)) break;
        seen.add(pageToken);
      } while (pageToken);
    }
    return { items: [...items.values()] };
  }
  async function chat(body) {
    const epoch = generation;
    const params = { part: 'id,snippet,authorDetails', maxResults: 200 };
    if (validChannel('youtube', body?.videoId)) {
      const videos = await api('videos', { part: 'liveStreamingDetails', id: body.videoId }, epoch);
      params.liveChatId = videos.items?.[0]?.liveStreamingDetails?.activeLiveChatId;
      if (!params.liveChatId) throw failure(404, 'チャットが見つかりません。配信の開始と公開範囲を確認してください。');
    } else if (text(body?.chatId) && text(body?.pageToken) && body.chatId.length <= 1024 && body.pageToken.length <= 4096) {
      params.liveChatId = body.chatId;
      params.pageToken = body.pageToken;
    } else throw failure(400, 'YouTubeの配信URLか動画IDを確認してください。');
    return chatPage(await api('liveChat/messages', params, epoch), params.liveChatId);
  }

  async function handle(req, res, url) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const redirect = url.pathname === '/auth/callback/youtube';
    const send = (code, data) => {
      res.writeHead(code, { 'Content-Type': (redirect ? 'text/plain' : 'application/json') + '; charset=utf-8' });
      res.end(redirect ? data.error || data.message : JSON.stringify(data));
    };
    try {
      await ready;
      if (redirect) {
        await callback(req, url);
        return send(200, { message: 'YouTubeにログインしました。このタブを閉じて、ぽこめ Reader に戻ってください。' });
      }
      const auth = url.pathname === '/api/auth/youtube';
      if (req.method === 'GET') {
        if (!readAllowed(req)) throw failure(403, 'このアプリから接続してください。');
        if (auth) return send(200, status());
        if (url.pathname === '/api/youtube/broadcasts') return send(200, await broadcasts());
      } else if (req.method === 'POST') {
        if (!writeAllowed(req)) throw failure(403, 'このアプリから操作してください。');
        if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'])) throw failure(415, 'JSONで送ってください。');
        const bytes = await readBody(req, 8192);
        let body;
        try { body = JSON.parse(bytes.toString('utf8')); } catch { throw failure(400, '要求が正しくありません。'); }
        if (url.pathname === '/api/youtube/chat') return send(200, await chat(body));
        if (auth && body && Object.keys(body).length === 1) {
          if (body.action === 'start') return send(200, start(req.socket.localPort));
          if (body.action === 'logout') return send(200, await logout());
          if (body.action === 'cancel') return send(200, await cancel());
        }
        throw failure(400, '操作が正しくありません。');
      }
      throw failure(404, '見つかりません。');
    } catch (error) {
      send(error.status || 503, { error: error.status ? error.message : '認証情報を処理できません。保存先を確認してください。' });
    }
  }
  return { handle, async close() { generation++; closing.abort(); await ready; await queue; await storage.close(); } };
}
