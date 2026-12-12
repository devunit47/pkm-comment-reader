import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatConnection, parseTwitchMessage, readSavedConnections, validChannel, youtubeVideoId, connectionPresentation } from '../src/shared/connections.js';
import { parseKickMessage } from '../src/browser/kick.js';
import { eventHeading } from '../src/shared/comment-model.js';

test('connection labels distinguish actual subscriptions from demos, pending connections and failures', () => {
  for (const status of ['デモモード', '未接続', '接続準備中', '接続失敗', '接続エラー — 通信環境を確認してください', '切断されました — 再接続してください', '再接続が必要です']) {
    assert.notEqual(connectionPresentation(status).kind, 'connected');
  }
  assert.equal(connectionPresentation('接続中').label, '接続済み');
  assert.equal(connectionPresentation('接続中').kind, 'connected');
  assert.equal(connectionPresentation('接続準備中').kind, 'connecting');
  assert.equal(connectionPresentation('デモモード').label, '未接続・デモ');
  assert.equal(connectionPresentation('切断されました — 再接続してください').label, '切断・要再接続');
  assert.equal(connectionPresentation('チャンネル情報の取得タイムアウト').detail, 'チャンネル情報の取得タイムアウト');
});

class FakeSocket {
  static instances = [];
  constructor(url) { this.url = url; this.sent = []; FakeSocket.instances.push(this); }
  send(text) { this.sent.push(text); }
  close() { this.closed = true; this.onclose?.(); }
  receive(data) { this.onmessage?.({ data: typeof data === 'string' ? data : JSON.stringify(data) }); }
}

function client(platform, options = {}) {
  const statuses = [], messages = [], connected = [];
  const connection = new ChatConnection(platform, {
    WebSocketClass: FakeSocket,
    onStatus: (...values) => statuses.push(values),
    onMessage: message => messages.push(message),
    onConnected: channel => connected.push(channel), ...options,
  });
  return { connection, statuses, messages, connected };
}
const kickMessage = (source = 'Kick', messageId = 'message-1') => ({
  event: { source, type: 'ChatMessage' }, timeStamp: '2026-10-01T10:00:00Z',
  data: { messageId, user: { name: 'same_user', login: 'same_user' }, text: 'Kick only' },
});
const hello = { request: 'Hello', info: { name: 'Streamer.bot' } };
const account = { id: 'account', status: 'ok', platforms: { kick: { broadcasterLogin: 'channel-two' } }, connected: ['kick'] };

test('Twitch and Streamer.bot receive independently and only use the confirmed Kick subscription', async t => {
  const twitch = client('twitch'), kick = client('kick');
  t.after(() => { twitch.connection.disconnect(); kick.connection.disconnect(); });
  await twitch.connection.connect('channel_one');
  await kick.connection.connect('');
  const tw = twitch.connection.socket, ki = kick.connection.socket;
  tw.onopen();
  tw.receive(':tmi.twitch.tv 366 justinfan123 #channel_one :End of /NAMES list');
  assert.equal(ki.url, 'ws://127.0.0.1:8080/');
  ki.receive(hello);
  assert.equal(JSON.parse(ki.sent[0]).request, 'GetBroadcaster');
  ki.receive(account);
  assert.deepEqual(JSON.parse(ki.sent[1]).events.Kick, ['ChatMessage', 'BroadcasterChatDisconnected']);
  ki.receive(kickMessage());
  assert.deepEqual(kick.messages, []);
  ki.receive({ status: 'ok', id: 'subscribe' });
  tw.receive(':same_user!same_user@same_user.tmi.twitch.tv PRIVMSG #channel_one :Twitch only');
  ki.receive(kickMessage());
  ki.receive(kickMessage());
  ki.receive(kickMessage('Twitch', 'other-room'));
  assert.equal(twitch.messages[0].text, 'Twitch only');
  assert.deepEqual(kick.messages.map(m => m.text), ['Kick only']);
  assert.deepEqual(kick.connected, ['channel-two']);
  twitch.connection.disconnect();
  assert.equal(ki.closed, undefined);
  ki.receive(kickMessage('Kick', 'message-2'));
  assert.equal(kick.messages.length, 2);
  ki.receive({ event: { source: 'Kick', type: 'BroadcasterChatDisconnected' } });
  assert.equal(ki.closed, true);
});

test('late events from old sockets and failed subscriptions do not change the last connected channel', async t => {
  for (const platform of ['twitch', 'kick']) {
    const { connection, connected, messages } = client(platform);
    t.after(() => connection.disconnect());
    await connection.connect('old_channel');
    const old = connection.socket;
    await connection.connect('new_channel');
    old.receive(':tmi.twitch.tv 366 justinfan #old_channel :End');
    old.receive(':user!user@host PRIVMSG #old_channel :obsolete');
    old.receive(hello); old.receive(account); old.receive({ id: 'subscribe', status: 'ok' }); old.receive(kickMessage());
    if (platform === 'kick') {
      const socket = connection.socket;
      socket.receive(hello); socket.receive(account); socket.receive({ id: 'subscribe', status: 'error' });
      assert.equal(socket.closed, true);
    }
    assert.deepEqual(connected, []); assert.deepEqual(messages, []);
  }
});

test('Streamer.bot authenticates a challenge without sending the password and rejects invalid ports', async t => {
  const { connection, connected } = client('kick');
  t.after(() => connection.disconnect());
  await assert.rejects(connection.connect('', { port: '8000@outside' }));
  await connection.connect('', { port: 8790, password: 'test-password' });
  const socket = connection.socket;
  assert.equal(socket.url, 'ws://127.0.0.1:8790/');
  await socket.onmessage({ data: JSON.stringify({ ...hello, authentication: { salt: 'salt', challenge: 'nonce' } }) });
  const auth = JSON.parse(socket.sent[0]);
  const { createHash } = await import('node:crypto');
  const hash = s => createHash('sha256').update(s).digest('base64');
  assert.equal(auth.authentication, hash(hash('test-passwordsalt') + 'nonce'));
  assert.doesNotMatch(socket.sent[0], /test-password/);
  socket.receive({ status: 'ok', id: auth.id });
  assert.equal(JSON.parse(socket.sent[1]).request, 'GetBroadcaster');
  socket.receive({ ...account, connected: [] });
  assert.equal(socket.closed, true); assert.deepEqual(connected, []);
});

test('previous connections restore separately and invalid saved values are ignored', () => {
  const saved = { connections: { twitch: 'Previous_TW', kick: 'previous-kick' } };
  assert.deepEqual(readSavedConnections(saved), { twitch: 'previous_tw', kick: 'previous-kick', youtube: '' });
  assert.deepEqual(readSavedConnections({ connections: null }), { twitch: '', kick: '', youtube: '' });
  assert.deepEqual(readSavedConnections({ connections: { twitch: 'https://twitch.tv/a', kick: 'safe-kick' } }), { twitch: '', kick: 'safe-kick', youtube: '' });
  assert.deepEqual(readSavedConnections(undefined), { twitch: '', kick: '', youtube: '' });
  assert.equal(validChannel('kick', '../private'), false);
  assert.equal(validChannel('twitch', 'has-hyphen'), false);
});

test('malformed and wrong-room messages do not enter a service history', () => {
  assert.equal(parseKickMessage({ ...kickMessage(), data: '{bad' }), null);
  assert.equal(parseKickMessage(kickMessage('YouTube')), null);
  assert.equal(parseTwitchMessage(':user!user@host PRIVMSG #other :hello', 'expected'), null);
  assert.deepEqual(parseTwitchMessage('@display-name=Name\\sHere :user!user@host PRIVMSG #expected :hello', 'expected'), { user: 'Name Here', login: 'user', text: 'hello', color: '', badges: [], roomId: '', parts: [{ type: 'text', text: 'hello' }] });
});

test('sender account identity survives different display names on both services', () => {
  assert.equal(parseTwitchMessage('@display-name=配信者 :owner!owner@host PRIVMSG #owner :hello', 'owner').login, 'owner');
  const event = { ...kickMessage(), data: { user: { name: 'Display Name', login: 'owner' }, text: 'hello' } };
  assert.equal(parseKickMessage(event).login, 'owner');
  assert.equal(parseKickMessage(kickMessage()).login, 'same_user');
});

test('Twitch uses browser WebSocket without a local server', async () => {
  let socket;
  const statuses = [];
  class FakeSocket {
    constructor(url) { socket = this; this.url = url; this.sent = []; }
    send(value) { this.sent.push(value); }
    close() {}
  }
  const connection = new ChatConnection('twitch', {
    WebSocketClass: FakeSocket,
    fetchImpl() { throw new Error('Twitch must not need a server'); },
    onStatus: value => statuses.push(value), onMessage() {}, onConnected() {},
  });
  try {
    await connection.connect('test_channel');
    assert.equal(socket.url, 'wss://irc-ws.chat.twitch.tv:443');
    socket.onopen();
    assert.ok(socket.sent.includes('JOIN #test_channel'));
    socket.onmessage({ data: ':server 366 anon #test_channel :End of names\r\n' });
    assert.equal(statuses.at(-1), '接続中');
  } finally { connection.disconnect(false); }
});

const notice = (tags, body = '', channel = 'expected') => `@${tags} :tmi.twitch.tv USERNOTICE #${channel}${body ? ` :${body}` : ''}`;
test('Twitch notices preserve optional bodies and verified event fields without system messages', () => {
  const message = parseTwitchMessage(notice('msg-id=resub;login=viewer;display-name=Name\\sHere;msg-param-sub-plan=Prime;msg-param-cumulative-months=6;msg-param-streak-months=2;msg-param-should-share-streak=1;emotes=25:2-6;system-msg=DO_NOT_USE', '😀 Kappa'), 'expected');
  assert.deepEqual(message.event, { kind: 'resub', plan: 'Prime', cumulativeMonths: 6, streakMonths: 2 });
  assert.equal(message.user, 'Name Here');
  assert.equal(message.parts[1].name, 'Kappa');
  assert.equal(JSON.stringify(message).includes('DO_NOT_USE'), false);
  const gift = parseTwitchMessage(notice('msg-id=subgift;login=giver;msg-param-recipient-user-name=recipient;msg-param-gift-months=3;msg-param-months=12'), 'expected');
  assert.equal(gift.text, '');
  assert.deepEqual(gift.event, { kind: 'gift', recipient: 'recipient', giftMonths: 3 });
  assert.equal(parseTwitchMessage(notice('msg-id=sub;login=viewer'), 'expected').event.kind, 'sub');
  assert.equal(parseTwitchMessage(notice('msg-id=submysterygift;login=giver'), 'expected').event.kind, 'giftBomb');
});

test('invalid numeric tags, unshared streaks, other rooms and unsupported notices cannot create information', () => {
  for (const bad of ['0', '-1', '1.2', '12abc', '9007199254740992', '']) {
    const message = parseTwitchMessage(notice(`msg-id=resub;msg-param-cumulative-months=${bad};msg-param-streak-months=8;msg-param-should-share-streak=0;msg-param-sub-plan=unknown`), 'expected');
    assert.deepEqual(message.event, { kind: 'resub' });
    assert.equal(parseTwitchMessage(`@bits=${bad} :viewer!viewer@host PRIVMSG #expected :Cheer100`, 'expected').event, undefined);
  }
  assert.equal(parseTwitchMessage('@bits=100 :viewer!viewer@host PRIVMSG #expected :Cheer100', 'expected').event.bits, 100);
  for (const kind of ['raid', 'bitsbadgetier', 'announcement', 'sharedchatnotice', 'unknown', 'constructor', '__proto__']) assert.equal(parseTwitchMessage(notice(`msg-id=${kind}`, 'body'), 'expected'), null);
  assert.equal(parseTwitchMessage(notice('msg-id=sub', '', 'other'), 'expected'), null);
  assert.equal(parseTwitchMessage(notice('msg-id=sub;source-room-id=2;room-id=1'), 'expected'), null);
});

test('anonymous gift formats never expose a synthetic sender or recipient as the gifter', () => {
  for (const tags of ['msg-id=anonsubgift;login=owner', 'msg-id=subgift;user-id=274598607;login=ananonymousgifter;display-name=AnAnonymousGifter', 'msg-id=anonsubmysterygift']) {
    const message = parseTwitchMessage(notice(tags + ';msg-param-recipient-display-name=Recipient'), 'expected');
    assert.equal(message.event.anonymous, true);
    assert.equal(message.user, ''); assert.equal(message.login, '');
  }
});

test('Twitch deduplicates the last 300 received IDs per connection, retaining ID-less and individual gifts', async t => {
  const twitch = client('twitch'); t.after(() => twitch.connection.disconnect());
  await twitch.connection.connect('expected'); const socket = twitch.connection.socket;
  socket.receive(':server 366 anon #expected :End\r\n');
  const send = tags => socket.receive(notice(tags));
  send('id=bomb;msg-id=submysterygift;login=giver');
  send('id=gift;msg-id=subgift;login=giver'); send('id=gift;msg-id=subgift;login=giver');
  send('msg-id=subgift;login=giver'); send('msg-id=subgift;login=giver');
  assert.equal(twitch.messages.length, 4);
  for (let i = 0; i < 300; i++) send(`id=n${i};msg-id=sub`);
  send('id=bomb;msg-id=submysterygift'); assert.equal(twitch.messages.length, 305);
  await twitch.connection.connect('expected');
  socket.receive(notice('msg-id=sub')); assert.equal(twitch.messages.length, 305);
  twitch.connection.socket.receive(':server 366 anon #expected :End\r\n' + notice('id=bomb;msg-id=submysterygift'));
  assert.equal(twitch.messages.length, 306);
});

// Tags as recorded from a real 20-person community gift (2026-10-10); names are placeholders.
test('community gifts carry their shared id and the recorded gift count', () => {
  const mass = parseTwitchMessage(notice('msg-id=submysterygift;login=giver;display-name=Giver;msg-param-community-gift-id=1938352412556766640;msg-param-mass-gift-count=20;msg-param-sender-count=20;msg-param-sub-plan=1000'), 'expected');
  assert.deepEqual(mass.event, { kind: 'giftBomb', plan: '1000', count: 20, group: '1938352412556766640' });
  assert.equal(eventHeading(mass.event), 'まとめてギフト・Tier 1・20人');
  const single = parseTwitchMessage(notice('msg-id=subgift;login=giver;msg-param-community-gift-id=1938352412556766640;msg-param-recipient-display-name=Recipient;msg-param-gift-months=1;msg-param-sender-count=0;msg-param-sub-plan=1000'), 'expected');
  assert.deepEqual(single.event, { kind: 'gift', plan: '1000', giftMonths: 1, recipient: 'Recipient', group: '1938352412556766640' });
  for (const bad of ['', 'a\\sb', 'x'.repeat(65)]) assert.equal(parseTwitchMessage(notice(`msg-id=subgift;msg-param-community-gift-id=${bad}`), 'expected').event.group, undefined);
});

test('YouTube accepts canonical video links with case-sensitive IDs only', () => {
  const id = 'Ab-cDef_123';
  for (const link of [id, 'https://youtu.be/' + id + '?t=1', 'https://www.youtube.com/watch?v=' + id + '&t=30',
    'https://youtube.com/live/' + id, 'https://m.youtube.com/shorts/' + id]) assert.equal(youtubeVideoId(link), id);
  for (const link of ['<invalid>', 'https://youtube.com.example/watch?v=' + id, 'https://evil@www.youtube.com/live/' + id,
    'http://youtu.be/' + id, 'https://youtu.be/' + id + '/extra', 'https://www.youtube.com/watch?v=short']) assert.equal(youtubeVideoId(link), '');
});

test('YouTube honors the service polling interval, separates history and ignores an outstanding page after disconnect', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [], batches = [], delayed = Promise.withResolvers();
  const { connection, connected, statuses } = client('youtube', {
    onBatch: (data, initial) => batches.push({ data, initial }),
    fetchImpl: async (url, init) => {
      assert.equal(url, '/api/youtube/chat');
      calls.push({ data: JSON.parse(init.body), signal: init.signal });
      if (calls.length === 3) return delayed.promise;
      return Response.json({ chatId: 'id', messages: [], pageToken: 'page' + calls.length, interval: calls.length === 1 ? 22000 : 1000 });
    },
  });
  t.after(() => connection.disconnect(false));
  await connection.connect('https://youtu.be/Ab-cDef_123');
  assert.deepEqual(connected, ['Ab-cDef_123']);
  assert.deepEqual(calls[0].data, { videoId: 'Ab-cDef_123' });
  t.mock.timers.tick(21999);
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls[1].data, { chatId: 'id', pageToken: 'page1' });
  assert.deepEqual(batches.map(batch => batch.initial), [true, false]);
  t.mock.timers.tick(5999);
  assert.equal(calls.length, 2);
  t.mock.timers.tick(1);
  assert.equal(calls.length, 3);
  connection.disconnect();
  assert.ok(calls[2].signal.aborted);
  delayed.resolve(Response.json({ messages: [{ id: 'late' }] }));
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(60000);
  assert.equal(batches.length, 2);
  assert.equal(statuses.at(-1)[0], '未接続');
  assert.equal(calls.length, 3);
});

test('a Kick disconnect while the subscription is being acknowledged takes precedence over a late success', async t => {
  const { connection, statuses, connected } = client('kick');
  t.after(() => connection.disconnect(false));
  await connection.connect('');
  const socket = connection.socket;
  socket.receive(hello);
  socket.receive(account);
  socket.receive({ event: { source: 'Kick', type: 'BroadcasterChatDisconnected' } });
  socket.receive({ status: 'ok', id: 'subscribe' });
  assert.equal(socket.closed, true);
  assert.deepEqual(connected, []);
  assert.equal(connectionPresentation(statuses.at(-1)[0]).kind, 'error');
});
