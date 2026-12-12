import { listenKick } from '../browser/kick.js';
import { enabledPlatforms } from './app-config.js';
import { normalizeCommentContent, normalizeCommentEvent, normalizeRoomId, parseTwitchEmotes } from './comment-model.js';
export function connectionPresentation(status) {
  if (status === '接続中') return { kind: 'connected', label: '接続済み', detail: 'コメント受信待機中' };
  if (status === '接続準備中') return { kind: 'connecting', label: '接続準備中', detail: '接続完了を待っています' };
  if (status === 'デモモード') return { kind: 'disconnected', label: '未接続・デモ', detail: 'サンプルコメントを表示中' };
  if (status === '未接続') return { kind: 'disconnected', label: '未接続', detail: '接続してコメントを受信' };
  if (status.startsWith('切断') || status === '再接続が必要です') return { kind: 'error', label: '切断・要再接続', detail: status };
  return { kind: 'error', label: '接続エラー', detail: status };
}

export function validChannel(platform, channel) {
  if (platform === 'youtube') return typeof channel === 'string' && /^[a-zA-Z0-9_-]{11}$/.test(channel);
  return typeof channel === 'string' && (platform === 'twitch'
    ? /^[a-z0-9_]{1,25}$/i.test(channel)
    : platform === 'kick' && /^[a-z0-9_-]{1,50}$/i.test(channel));
}

export function normalizeConnections(saved) {
  const result = Object.fromEntries(enabledPlatforms.map(name => [name, '']));
  for (const platform of Object.keys(result)) {
    if (validChannel(platform, saved?.[platform])) result[platform] = platform === 'youtube' ? saved[platform] : saved[platform].toLowerCase();
  }
  return result;
}

export function readSavedConnections(settings) {
  return normalizeConnections(settings?.connections);
}

export function parseTwitchMessage(line, channel) {
  const match = line.match(/^(?:@([^ ]+) )?:([^ ]+) (PRIVMSG|USERNOTICE) #([^ :]+)(?: :([\s\S]*))?$/);
  if (!match || match[4].toLowerCase() !== channel.toLowerCase()) return null;
  const tags = Object.fromEntries((match[1] || '').split(';').filter(tag => tag.includes('='))
    .map(tag => { const index = tag.indexOf('='); return [tag.slice(0, index), tag.slice(index + 1).replace(/\\(.)/g,
      (_, value) => ({ s: ' ', ':': ';', r: '\r', n: '\n', '\\': '\\' })[value] ?? value)]; }));
  const number = key => /^\d+$/.test(tags[key] || '') && Number.isSafeInteger(Number(tags[key])) && Number(tags[key]) > 0 ? Number(tags[key]) : undefined;
  let event;
  const notice = match[3] === 'USERNOTICE';
  if (notice) {
    // Notices copied from Shared Chat are outside this feature's scope.
    if (tags['source-room-id'] && tags['source-room-id'] !== tags['room-id']) return null;
    // Twitch's 2018 launch notice lists anon msg-ids and AnAnonymousGifter (274598607).
    // Recognize both to avoid treating the pseudo-account or channel owner as the gifter.
    // https://discuss.dev.twitch.com/t/anonymous-sub-gifting-to-launch-11-15-launch-details/18683
    // These documented historical forms do not establish current anonymous IRC delivery.
    const kinds = { sub: 'sub', resub: 'resub', subgift: 'gift', submysterygift: 'giftBomb', anonsubgift: 'gift', anonsubmysterygift: 'giftBomb' };
    if (!Object.hasOwn(kinds, tags['msg-id'])) return null;
    const kind = kinds[tags['msg-id']];
    event = normalizeCommentEvent({ kind, plan: tags['msg-param-sub-plan'], cumulativeMonths: number('msg-param-cumulative-months'),
      streakMonths: tags['msg-param-should-share-streak'] === '1' ? number('msg-param-streak-months') : undefined,
      giftMonths: number('msg-param-gift-months'), count: number('msg-param-mass-gift-count'), group: tags['msg-param-community-gift-id'], recipient: tags['msg-param-recipient-display-name'] || tags['msg-param-recipient-user-name'] || tags['msg-param-recipient-name'],
      anonymous: tags['msg-id'].startsWith('anon') || tags['user-id'] === '274598607' || tags.login?.toLowerCase() === 'ananonymousgifter' });
  } else {
    if (!match[2].includes('!') || match[5] === undefined) return null;
    event = normalizeCommentEvent({ kind: 'bits', bits: number('bits') });
  }
  const login = (event?.anonymous ? '' : notice ? tags.login || '' : match[2].split('!')[0]).slice(0, 200);
  const user = (event?.anonymous ? '' : tags['display-name'] || login).slice(0, 200);
  const body = match[5] || '';
  return { user, login, ...normalizeCommentContent({ text: body, color: tags.color,
    roomId: tags['room-id'], badges: (tags.badges || '').split(',').map(badge => { const [set, version, extra] = badge.split('/'); return extra === undefined ? { set, version } : null; }), parts: parseTwitchEmotes(body, tags.emotes) }),
    ...(event ? { event } : {}), ...(tags.id ? { id: tags.id.slice(0, 200) } : {}) };
}

export function youtubeVideoId(input) {
  if (validChannel('youtube', input)) return input;
  let url;
  try { url = new URL(input); } catch { return ''; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return '';
  const parts = url.pathname.split('/').filter(Boolean);
  let id;
  if (url.hostname === 'youtu.be' && parts.length === 1) id = parts[0];
  if (['www.youtube.com', 'youtube.com', 'm.youtube.com'].includes(url.hostname)) {
    if (url.pathname === '/watch') id = url.searchParams.get('v');
    else if (['live', 'shorts'].includes(parts[0]) && parts.length === 2) id = parts[1];
  }
  return validChannel('youtube', id) ? id : '';
}

// Each instance owns one service's transport, timers and callbacks.
export class ChatConnection {
  constructor(platform, { onStatus, onMessage, onConnected, onRoomId = () => {}, onBatch = () => {},
    WebSocketClass = globalThis.WebSocket, fetchImpl = (...args) => globalThis.fetch(...args), timeoutMs = 15000 }) {
    this.onBatch = onBatch;
    this.platform = platform;
    this.onStatus = onStatus;
    this.onMessage = onMessage;
    this.onConnected = onConnected;
    this.onRoomId = onRoomId;
    this.WebSocketClass = WebSocketClass;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.generation = 0;
    this.socket = null;
    this.roomId = '';
  }

  disconnect(report = true) {
    this.generation++;
    this.lookup?.abort();
    this.lookup = null;
    clearTimeout(this.timer);
    const old = this.socket;
    this.socket = null;
    this.roomId = '';
    old?.close();
    if (report) this.onStatus('未接続', '');
  }

  async connect(channel, { port = 8080, password = '' } = {}) {
    channel = this.platform === 'youtube' ? youtubeVideoId(channel.trim()) : channel.trim().toLowerCase();
    if (this.platform === 'kick') {
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('ポート番号を確認してください。');
    } else if (!validChannel(this.platform, channel)) throw new Error('接続先を確認してください。');
    this.disconnect(false);
    const generation = this.generation;
    const current = () => generation === this.generation;
    const fail = message => {
      if (!current()) return;
      this.disconnect(false);
      this.onStatus(message, channel);
    };
    this.onStatus('接続準備中', channel);
    if (this.platform === 'youtube') {
      const controller = new AbortController();
      this.lookup = controller;
      const poll = async (cursor = null) => {
        if (!current()) return;
        const timeout = setTimeout(() => fail('YouTubeの応答がありません。再接続してください。'), 30000);
        this.timer = timeout;
        try {
          const response = await this.fetchImpl('/api/youtube/chat', { method: 'POST', signal: controller.signal,
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cursor || { videoId: channel }) });
          const data = await response.json();
          clearTimeout(timeout);
          if (!current()) return;
          if (!response.ok || !Array.isArray(data.messages)) return fail(data.error || 'YouTubeの受信に失敗しました。');
          if (!cursor) { this.onStatus('接続中', channel); this.onConnected(channel); }
          this.onBatch(data, !cursor);
          if (!data.pageToken || !data.chatId) return fail('切断されました。配信が終了しました。');
          this.timer = setTimeout(() => poll({ chatId: data.chatId, pageToken: data.pageToken }), Math.max(6000, data.interval || 0));
        } catch {
          clearTimeout(timeout);
          if (current()) fail('YouTubeに接続できません。再接続してください。');
        }
      };
      return poll();
    }
    let ws;
    try {
      ws = new this.WebSocketClass(this.platform === 'kick' ? `ws://127.0.0.1:${port}/` : 'wss://irc-ws.chat.twitch.tv:443');
    } catch { fail('接続失敗'); return; }
    this.socket = ws;
    this.timer = setTimeout(() => fail('接続タイムアウト — 再接続してください'), this.timeoutMs);
    const connected = (name = channel) => {
      clearTimeout(this.timer);
      channel = name;
      this.onStatus('接続中', channel);
      this.onConnected(channel);
    };
    const messageIds = new Set();
    const receive = message => {
      if (message.id) {
        if (messageIds.has(message.id)) return;
        messageIds.add(message.id);
        if (messageIds.size > 300) messageIds.delete(messageIds.values().next().value);
      }
      this.onMessage(message);
    };
    ws.onerror = () => fail(this.platform === 'kick' ? 'Streamer.botのWebSocket Serverを起動し、ポートを確認してください。' : '接続エラー — 通信環境を確認してください');
    ws.onclose = () => fail('切断されました — 再接続してください');
    if (this.platform === 'kick') return listenKick(ws, password, { current, connected, receive, fail });
    let joined = false;
    ws.onopen = () => {
      if (!current()) return;
      ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
      ws.send(`NICK justinfan${Math.floor(Math.random() * 900000) + 100000}`);
      ws.send(`JOIN #${channel}`);
    };
    ws.onmessage = event => {
      if (!current()) return;
      for (const line of String(event.data).split('\r\n')) {
        if (line.startsWith('PING ')) { ws.send(line.replace(/^PING/, 'PONG')); continue; }
        if (!joined && line.includes(' 366 ') && line.includes(` #${channel} `)) {
          joined = true;
          connected();
        }
        const roomState = line.match(/^@([^ ]+) :[^ ]+ ROOMSTATE #([^ :]+)$/);
        if (roomState && roomState[2].toLowerCase() === channel) {
          const roomId = normalizeRoomId(roomState[1].split(';').find(tag => tag.startsWith('room-id='))?.slice(8));
          if (roomId && roomId !== this.roomId) { this.roomId = roomId; this.onRoomId(roomId); }
        }
        const message = parseTwitchMessage(line, channel);
        if (joined && message && (!message.id || !messageIds.has(message.id))) {
          if (message.roomId && message.roomId !== this.roomId) { this.roomId = message.roomId; this.onRoomId(message.roomId); }
          if (!message.roomId) message.roomId = this.roomId;
          receive(message);
        }
        if (line.includes(' NOTICE ') && /Login authentication failed|Improperly formatted auth/.test(line)) {
          fail('認証エラー'); return;
        }
        if (line.includes(' RECONNECT')) { fail('再接続が必要です'); return; }
      }
    };
  }
}
