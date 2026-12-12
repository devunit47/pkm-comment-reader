// Streamer.bot receives the official Kick webhook. Only subscribe to the
// local broadcaster's chat, never to the global stream of bot actions.
export function parseKickMessage(packet) {
  if (packet?.event?.source !== 'Kick' || packet.event.type !== 'ChatMessage') return null;
  const data = packet.data;
  const user = data?.user?.name || data?.user?.login;
  if (typeof user !== 'string' || !user.trim() || typeof data.text !== 'string' || !data.text) return null;
  return { user: user.slice(0, 200), login: typeof data.user.login === 'string' ? data.user.login.slice(0, 200) : user,
    text: data.text.slice(0, 2000), id: typeof data.messageId === 'string' ? data.messageId.slice(0, 200) : '',
    createdAt: packet.timeStamp ?? packet.timestamp };
}

async function digest(text) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

export function listenKick(socket, password, { current, connected, receive, fail }) {
  let phase = 'hello';
  const send = (id, request, fields = {}) => {
    if (!current()) return;
    phase = id;
    socket.send(JSON.stringify({ id, request, ...fields }));
  };
  socket.onmessage = async event => {
    if (!current()) return;
    let packet;
    try { packet = JSON.parse(event.data); } catch { return; }
    if (!packet || typeof packet !== 'object') return;
    if (phase === 'hello') {
      if (packet.request !== 'Hello') return;
      if (packet.authentication && password) {
        const { salt, challenge } = packet.authentication;
        if (typeof salt !== 'string' || typeof challenge !== 'string') return fail('Streamer.botの認証情報が不正です。');
        phase = 'hashing';
        try {
          const secret = await digest(password + salt);
          password = '';
          send('auth', 'Authenticate', { authentication: await digest(secret + challenge) });
        } catch { if (current()) fail('Streamer.botの認証に失敗しました。'); }
      } else {
        password = '';
        send('account', 'GetBroadcaster');
      }
      return;
    }
    if ((phase === 'subscribe' || phase === 'ready') && packet.event?.source === 'Kick' &&
        packet.event.type === 'BroadcasterChatDisconnected') return fail('切断されました。Kickの連携を確認してください。');
    if (phase === 'ready') {
      const message = parseKickMessage(packet);
      if (message) receive(message);
      return;
    }
    if (packet.id !== phase || phase === 'hashing') return;
    if (packet.status !== 'ok') return fail('Streamer.botの認証とKickの連携を確認してください。');
    if (phase === 'auth') send('account', 'GetBroadcaster');
    else if (phase === 'account') {
      const account = packet.platforms?.kick?.broadcasterLogin;
      if (typeof account !== 'string' || !/^[a-z0-9_-]{1,50}$/i.test(account) ||
          !Array.isArray(packet.connected) || !packet.connected.includes('kick')) return fail('Streamer.botでKick配信者アカウントを連携してください。');
      channel = account.toLowerCase();
      send('subscribe', 'Subscribe', { events: { Kick: ['ChatMessage', 'BroadcasterChatDisconnected'] } });
    } else if (phase === 'subscribe') {
      phase = 'ready';
      connected(channel);
    }
  };
  let channel;
}
