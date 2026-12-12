import { validChannel } from '../shared/connections.js';

export function initializeYouTube({ subscribe, onLogout, notify }) {
  const $ = id => document.getElementById(id);
  const buttons = [$('youtube-login'), $('youtube-account-action')];
  const select = $('youtube-broadcasts');
  let state = '', sessionId, generation = 0, listGeneration = 0, timer;
  const request = async action => {
    const response = await fetch('/api/auth/youtube', action ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }),
    } : { cache: 'no-store' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'ログイン処理に失敗しました。');
    return result;
  };

  function show(data) {
    const signedIn = data.status === 'signed-in';
    const previous = state;
    const replaced = signedIn && previous === 'signed-in' && data.sessionId !== sessionId;
    sessionId = signedIn ? data.sessionId : undefined;
    state = data.status;
    const pending = state === 'pending';
    const disabled = state === 'unconfigured' || state === 'signing-out';
    const message = signedIn ? 'ログイン中：' + data.displayName
      : pending ? '通常のブラウザで承認してください。'
        : state === 'unconfigured' ? '初期設定が必要です。「設定」→「接続」を確認してください。'
          : state === 'signing-out' ? 'ログアウト中…' : data.error || 'Googleで配信を選べます。';
    $('youtube-account').textContent = message;
    $('youtube-settings-status').textContent = state === 'unconfigured' ? 'Googleの初期設定が必要です。下の手順に従ってください。' : message;
    for (const button of buttons) {
      button.disabled = disabled;
      button.textContent = signedIn ? 'ログアウト' : pending ? '認証を取り消す' : 'Googleでログイン';
    }
    $('youtube-setup').hidden = state !== 'unconfigured';
    $('youtube-login').hidden = signedIn || state === 'unconfigured';
    $('youtube-choose').hidden = !signedIn;
    $('youtube-channel').disabled = !signedIn;
    $('youtube-connection-toggle').hidden = !signedIn;
    if (!signedIn || replaced) {
      listGeneration++;
      $('youtube-load').disabled = false;
      $('broadcast-label').hidden = true;
      $('youtube-error').hidden = true;
      select.replaceChildren();
      if (previous === 'signed-in') onLogout();
    }
    clearTimeout(timer);
    if (pending) timer = setTimeout(refresh, 2500);
  }
  async function refresh(announcement) {
    const version = ++generation;
    if (announcement?.status === 'signing-out') { show(announcement); return; }
    try {
      const data = await request();
      if (generation === version) show(data);
    } catch {
      if (generation === version) {
        $('youtube-account').textContent = 'ログイン状態を取得できません。';
        timer = setTimeout(refresh, 10000);
      }
    }
  }
  for (const button of buttons) button.onclick = async () => {
    const action = state === 'signed-in' ? 'logout' : state === 'pending' ? 'cancel' : 'start';
    let tab;
    if (action === 'start') {
      if (window.obsstudio) { notify('通常のブラウザでぽこめ Readerを開いてログインしてください。'); return; }
      tab = window.open('about:blank', '_blank');
      if (!tab) { notify('ポップアップを許可してから再度お試しください。'); return; }
      tab.opener = null;
    }
    generation++;
    clearTimeout(timer);
    if (action === 'logout') show({ status: 'signing-out' });
    for (const item of buttons) item.disabled = true;
    try {
      const data = await request(action);
      if (tab) {
        const url = new URL(data.url);
        if (url.origin !== 'https://accounts.google.com') throw new Error('認証URLが正しくありません。');
        tab.location.replace(url.href);
      }
    } catch (error) {
      tab?.close();
      notify(error.message);
    } finally { refresh(); }
  };
  $('youtube-load').onclick = async () => {
    const version = ++listGeneration;
    $('youtube-load').disabled = true;
    $('youtube-error').hidden = true;
    $('broadcast-label').hidden = true;
    select.replaceChildren(new Option('配信を選択', ''));
    try {
      const response = await fetch('/api/youtube/broadcasts');
      const data = await response.json();
      if (version !== listGeneration) return;
      if (!response.ok) throw new Error(data.error);
      for (const item of data.items) {
        if (validChannel('youtube', item.id)) select.add(new Option((item.live ? '配信中 · ' : '予定 · ') + (item.title || item.id), item.id));
      }
      if (select.options.length === 1) throw new Error('配信中・予定の枠がありません。URLでも接続できます。');
      $('broadcast-label').hidden = false;
      select.focus();
    } catch (error) {
      if (version !== listGeneration) return;
      $('youtube-error').textContent = error.message || '配信一覧を取得できません。';
      $('youtube-error').hidden = false;
    } finally { if (version === listGeneration) $('youtube-load').disabled = false; }
  };
  select.onchange = () => { $('youtube-channel').value = select.value; };
  $('youtube-channel').oninput = () => { select.value = ''; };
  subscribe(refresh);
  refresh();
}
