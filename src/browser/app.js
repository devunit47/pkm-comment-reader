import { renderStageAppearance, renderStageComments, renderPinnedComment, markClippedComments } from './stage-appearance.js';
import { OutputPublisher, OUTPUT_SIZES } from '../shared/output-protocol.js';
import { initializeOutputPanel } from './output-panel.js';
import { initializeDesignPreview } from './design-preview.js';
import { initializeDesignPresets } from './design-presets.js';
import { initializeCustomization } from './customization.js';
import { exportSettings, parseSettings, restoreSettings, LEGACY_APPEARANCE_KEYS, MAX_SETTINGS_FILE_BYTES } from './settings-backup.js';
import { createDesignStore } from './design-client.js';
import { createSettingsStore } from './settings-client.js';
import { SETTINGS_FIELDS } from '../shared/settings-model.js';
import { resolveStudioImages, nearestRatio, talkActorImage, talkLayout } from '../shared/design-model.js';
import { readSpeechEngines, LocalSpeechPlayer, normalizeLocalVoices, speechCredit, speechDisplayCredits } from '../shared/speech-engine.js';
import { createChatState, addMessage, userRule, messageHidden, clearMessages, reconcilePinned, setPinned } from './chat-state.js';
import { commentAuthor, hasCommentUser, eventHeading, eventDetails } from '../shared/comment-model.js';
import { ChatConnection, readSavedConnections, validChannel, youtubeVideoId, connectionPresentation } from '../shared/connections.js';
import { normalizeSpeechOptions, prepareSpeechText, shouldAutoRead, rememberAutoRead, createSpeechHistory, isSpeechUserExcluded, readSavedAutoSpeech } from './speech-options.js';
import { readSavedVoices, readHistoryLimit, normalizeHistoryLimit } from '../shared/studio.js';
import { initializeReader, readerRows } from './reader.js';
import { initializeYouTube } from './youtube.js';
import { enabledPlatforms } from '../shared/app-config.js';
import { initializeWorkspace } from './workspace.js';
import { initializeTalkView } from './talk-view.js';
import { initializeTheme } from '../shared/theme.js';
import { initializeTwitchLogin } from './twitch-login.js';
import { createTwitchBadgeClient } from './twitch-badge-client.js';

const talkStage = document.getElementById('talk-stage');
const $ = id => document.getElementById(id) ?? (id === 'talk-stage' ? talkStage : talkStage.querySelector(`#${id}`));
const names = { twitch: 'Twitch', kick: 'Kick', youtube: 'YouTube' };
const states = Object.fromEntries(enabledPlatforms.map(platform => [platform, createChatState()]));
const fromStates = field => Object.fromEntries(enabledPlatforms.map(platform => [platform, states[platform][field]]));
// Only the home and talk controls can switch the on-air service.
let active = 'twitch', settingsPlatform = active, merged = false, menuSource = active;
const mergedFilters = { filter: 'all', search: '' };
const filters = () => merged ? mergedFilters : states[active];
let session = 0;
// Personal operating settings and the shareable appearance stay separate.
const settingsStore = await createSettingsStore();
const savedSettings = settingsStore.settings;
let reader = savedSettings.reader;
const savedConnections = readSavedConnections(savedSettings);
const savedAutoSpeech = readSavedAutoSpeech(savedSettings);
const enginePreferences = readSpeechEngines(savedSettings);
const engineVoices = { voicevox: null, coeiroink: null };
let voiceLoadGeneration = 0;
const localSpeech = new LocalSpeechPlayer({ onError: message => { $('engine-status').textContent = message + ' 音声ソフトを起動して「声を再取得」を押し、音声テストを試してください。'; notify(message); stop(); } });
const savedVoices = readSavedVoices(savedSettings);
for (const platform of Object.keys(states)) {
  states[platform].autoSpeech = savedAutoSpeech[platform];
  states[platform].voice = savedVoices[platform];
  states[platform].speechOptions = normalizeSpeechOptions(savedSettings.speechOptions[platform]);
  states[platform].rules = Object.assign(Object.create(null), savedSettings.users[platform]);
}
const designStore = await createDesignStore();
const talkView = initializeTalkView(talkStage, { onPointerDown() {
  const popover = $('stage-volume-dialog');
  if (popover.matches(':popover-open')) popover.hidePopover();
} });
let studio = designStore.design.studio;
let shownTalkRatio = nearestRatio(...(OUTPUT_SIZES[designStore.design.outputSize] ?? OUTPUT_SIZES['1280x720']));
let historyLimit = readHistoryLimit(savedSettings);
for (const state of Object.values(states)) state.historyLimit = historyLimit;
let currentSpeech = null;
let stageCredit = '';
let outputPanel;
const outputPublisher = new OutputPublisher({ onStatus: status => outputPanel?.setStatus(status) });
const twitchBadges = createTwitchBadgeClient({ state: states.twitch, onChange() { if (active === 'twitch') renderStageChat(); } });
twitchBadges.setEnabled(studio.commentBadges);
initializeTwitchLogin(document.getElementById('twitch-login'), { subscribe: settingsStore.subscribeAuth, onChange: state => {
  twitchBadges.setAuth(state);
  $('twitch-account').hidden = state.status !== 'signed-in';
  $('twitch-account').textContent = state.status === 'signed-in' ? `ログイン中：${state.displayName || state.login || 'Twitch アカウント'}` : '';
} });
// null means the preview shows a selection; a string snapshots played audio.
let previewSpeechCredit = null;
let speechDisplayTimer;

const supported = 'speechSynthesis' in window;
let voices = [];
let pendingSpeech = 0;
let speechGeneration = 0;

function notify(text) {
  $('notice').textContent = text;
  $('notice').style.display = 'block';
  clearTimeout(notify.timer);
  notify.timer = setTimeout(() => { $('notice').style.display = 'none'; }, 3500);
}

function saveSetting(field, value) {
  settingsStore.set(field, value).catch(error => {
    // Guards may reject before an optimistic update; undo the local control too.
    reflectSettings({ fields: [field], failed: true });
    notify('設定を保存できませんでした。' + error.message);
  });
}

function make(tag, className, text) {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

function renderConnection() {
  const state = states[active];
  const presentation = connectionPresentation(state.status);
  $('demo-area').hidden = state.status !== 'デモモード' || (merged && Object.values(states).some(service => service.status !== 'デモモード'));
  $('chat-connection-status').hidden = merged;
  $('output-platform').value = active;
  $('output-choice').dataset.source = active;
  for (const label of [$('preview-service'), $('pinned-service')]) {
    label.dataset.source = active;
    label.textContent = names[active];
  }
  $('merge-output').textContent = names[active];
  $('clear').textContent = merged ? names[active] + 'をクリア' : 'クリア';
  $('chat-connection-status').textContent = presentation.label;
  $('chat-connection-status').dataset.state = presentation.kind;
  $('stage-platform').textContent = names[active];
  $('stage-platform').dataset.service = active;
  for (const button of document.querySelectorAll('[data-stage-platform]')) button.hidden = button.dataset.stagePlatform === active;
  $('stage-channel').textContent = state.channel ? (active === 'youtube' ? '' : '#') + state.channel : '';
  $('stage-connection').textContent = presentation.label;
  $('stage-connection').dataset.state = presentation.kind;
  for (const platform of Object.keys(states)) {
    const service = states[platform];
    const view = connectionPresentation(service.status);
    const disconnectable = ['connected', 'connecting'].includes(view.kind);
    const toggle = $(`${platform}-connection-toggle`);
    toggle.textContent = disconnectable ? '切断' : '接続する';
    toggle.formNoValidate = disconnectable;
    toggle.closest('.connection-card').dataset.status = view.kind;
    $(`${platform}-channel-input`).hidden = disconnectable;
    toggle.setAttribute('aria-label', `${names[platform]}${disconnectable ? 'を切断' : 'に接続'}`);
    toggle.title = disconnectable ? '接続を切断します' : names[platform] + 'に接続します';
    const badge = $(`${platform}-tab-status`);
    badge.textContent = view.label;
    badge.dataset.state = view.kind;
    badge.title = view.detail;
    $(`${platform}-tab-channel`).textContent = service.channel ? (platform === 'youtube' ? '' : '#') + service.channel : platform === 'kick' ? '連携先を自動取得' : 'チャンネル未接続';
    $(`${platform}-connection-detail`).textContent = view.detail + (view.kind === 'error' && platform === 'twitch' ? ' チャンネル名とネット接続を確認し、接続し直してください。' : '');
  }
}

function renderSelection() {
  previewSpeechCredit = null;
  renderSpeechCredits();
  const state = states[active];
  const message = state.selected;
  $('preview-user').textContent = message ? commentAuthor(message) : 'ぽこめ Reader';
  $('preview-text').textContent = message
    ? !message.text ? '読み上げる本文がありません' : (isSpeechUserExcluded(message, state.channel, state.speechOptions) ? '' : prepareSpeechText(message.text, state.speechOptions, active, message.parts)) || 'このコメントは読み上げ対象外です。'
    : `${names[active]}のコメントを待っています。`;
  if (!$('user-actions').matches(':popover-open')) renderActions(active, message);
  $('read-selected').disabled = !!message && !message.text;
}

function renderActions(platform, message) {
  menuSource = platform;
  const state = states[platform];
  $('selected-user').textContent = message ? commentAuthor(message) : 'コメントを選択してください';
  $('other-source').hidden = platform === active;
  $('other-source').textContent = names[platform] + 'の投稿です。固定・読み上げは' + names[active] + 'のみです。';
  $('hide-user').disabled = !hasCommentUser(message);
  $('mute-user').disabled = !hasCommentUser(message);
  $('hide-user').textContent = message && userRule(state, message.user).hidden ? '↺ 非表示解除' : '⊘ ユーザーを非表示';
  $('mute-user').textContent = message && userRule(state, message.user).muted ? '↺ 除外解除' : '◖ 読み上げ除外';
  $('pin-comment').disabled = !message || platform !== active;
  $('pin-comment').textContent = message && state.pinned?.id === String(message.id) ? 'このコメントの固定を解除' : 'このコメントを固定';
}

function render() {
  document.querySelectorAll('[data-comment-filter]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.commentFilter === filters().filter));
  });
  const state = states[active];
  const visible = readerRows(states, active, merged, mergedFilters);
  const title = merged ? 'マージ' : names[active];
  $('merge-info').hidden = !merged;
  $('merge-toggle').setAttribute('aria-pressed', String(merged));
  for (const tab of document.querySelectorAll('[data-platform]')) {
    tab.disabled = merged;
    tab.title = merged ? 'マージ中の切り替えは「配信・読み上げ」から行います。' : names[tab.dataset.platform] + 'の表示・配信・読み上げに切り替えます。';
  }
  $('merge-toggle').textContent = merged ? '個別表示に戻す' : 'マージ表示';
  $('visible-count').parentElement.querySelector('small').hidden = merged;
  $('visible-count').hidden = merged;
  const list = $('comment-list');
  const bottom = list.scrollHeight - list.scrollTop - list.clientHeight < 50;
  const demo = $('demo-area');
  list.replaceChildren();
  const fragment = document.createDocumentFragment();
  for (const { message, platform } of visible) {
    const row = make('div', `comment pokome-comment${state.selected?.id === message.id ? ' selected' : ''}`, '');
    const pref = reader[platform];
    row.dataset.source = platform;
    row.style.fontSize = pref.size + 'px';
    row.style.paddingBlock = pref.gap + 'px';
    if (pref.color) row.style.setProperty('--source-color', pref.color);
    const source = make('span', 'source-label', names[platform]);
    if (message.event) row.dataset.event = message.event.kind;
    const name = make('button', 'username pokome-comment__author', '');
    name.textContent = commentAuthor(message);
    name.setAttribute('aria-haspopup', 'dialog');
    name.setAttribute('aria-controls', 'user-actions');
    name.setAttribute('aria-label', commentAuthor(message) + ' の操作');
    name.title = 'ユーザー・コメントの操作メニューを開く';
    const openActions = event => {
      states[platform].selected = message;
      if (platform === active) renderSelection();
      renderActions(platform, message);
      for (const item of list.querySelectorAll('.comment')) {
        item.classList.toggle('selected', item === row);
        item.querySelector('.message').setAttribute('aria-pressed', String(item === row));
      }
      const rect = event.currentTarget.getBoundingClientRect();
      const menu = $('user-actions');
      menu.showPopover();
      menu.style.left = Math.max(8, Math.min(rect.left, innerWidth - menu.offsetWidth - 8)) + 'px';
      menu.style.top = Math.max(8, Math.min(rect.bottom + 6, innerHeight - menu.offsetHeight - 8)) + 'px';
      (hasCommentUser(message) ? $('hide-user') : platform === active ? $('pin-comment') : $('hide-comment')).focus();
    };
    const body = make('button', 'message pokome-comment__body', [eventHeading(message.event), eventDetails(message.event, message.user), message.text].filter(Boolean).join(' — '));
    body.title = 'ユーザー・コメントの操作メニューを開く';
    body.setAttribute('aria-pressed', String(state.selected?.id === message.id));
    for (const trigger of [name, body]) {
      trigger.setAttribute('aria-haspopup', 'dialog');
      trigger.setAttribute('aria-controls', 'user-actions');
      trigger.onclick = openActions;
    }
    row.append(source, name, body);
    if (pref.time) row.append(make('span', 'time', message.time));
    fragment.append(row);
  }
  list.append(fragment);
  if (!visible.length) list.append(make('p', 'empty', `${title}の表示するコメントがありません。`));
  list.append(demo);
  if (bottom) list.scrollTop = list.scrollHeight;
  $('visible-count').textContent = visible.length;
  $('chat-platform').textContent = title;
  $('comment-list').setAttribute('aria-label', `${title}の受信コメント`);
  renderConnection();
  renderUsers();
  renderStageChat();
}

function renderIncoming(platform) {
  if (platform === active || merged) render();
  else if (platform === settingsPlatform) renderUsers();
}

function add(platform, user, text, createdAt, login = user, readAutomatically = true, identity = {}, batch = false) {
  const state = states[platform];
  if (platform === 'twitch') identity = twitchBadges.resolve(identity);
  const message = addMessage(state, user, text, ++session, createdAt, login, identity);
  if (!message) return;
  message.receivedAt = Date.now();
  if (platform === 'youtube') {
    message.providerId = identity.id;
    message.owner = identity.owner === true;
  }
  if (!batch) renderIncoming(platform);
  if (platform === active) {
    if (readAutomatically && message.text && state.autoSpeech && !messageHidden(state, message) && (!hasCommentUser(message) || !userRule(state, message.user).muted)) speak(message, true);
  }
}

function speak(message, automatic = false) {
  if (!message.text) { if (!automatic) notify('読み上げる本文がありません'); return; }
  const preference = enginePreferences[active];
  if (!supported && preference.engine === 'browser') { notify('このブラウザは読み上げに対応していません。'); return; }
  if (preference.engine !== 'browser' && !preference[preference.engine]) { notify('音声ソフトを起動し、声を取得・選択してください。'); return; }
  if (pendingSpeech >= 20) return;
  const state = states[active];
  if (isSpeechUserExcluded(message, state.channel, state.speechOptions)) {
    if (!automatic) notify('このユーザーは設定により読み上げ対象外です。');
    return;
  }
  const text = prepareSpeechText(message.text, state.speechOptions, active, message.parts);
  if (!text) { if (!automatic) notify('エモートのみ・URLのみ・コマンドなど、読み上げ対象外です。'); return; }
  if (automatic && !shouldAutoRead(state.speechHistory, message.user, text, state.speechOptions)) return;
  const platform = active;
  // Capture provenance now, before queued synthesis or a later metadata refresh.
  const credit = speechCredit(preference.engine, preference[preference.engine], engineVoices[preference.engine]);
  const generation = speechGeneration;
  const spokenText = (state.readName ? `${message.user}さん。` : '') + text;
  const utterance = preference.engine === 'browser' ? new SpeechSynthesisUtterance(spokenText) : { text: spokenText };
  utterance.lang = 'ja-JP';
  utterance.rate = state.rate;
  utterance.volume = state.volume;
  utterance.voice = voices.find(voice => voice.voiceURI === state.voice) || null;
  pendingSpeech++;
  utterance.onstart = () => {
    if (generation !== speechGeneration || platform !== active) return;
    $('speech-status').textContent = '読み上げ中';
    $('speech-status').dataset.speaking = 'true';
    $('preview-user').textContent = message.user;
    $('preview-text').textContent = text;
    clearTimeout(speechDisplayTimer);
    previewSpeechCredit = credit;
    currentSpeech = { user: message.user, text, utterance, credit, speaking: true };
    renderStageSpeech();
  };
  const done = () => {
    if (generation !== speechGeneration) return;
    pendingSpeech = Math.max(0, pendingSpeech - 1);
    if (currentSpeech?.utterance === utterance) {
      currentSpeech.speaking = false;
      renderStageSpeech();
      speechDisplayTimer = setTimeout(() => {
        if (currentSpeech?.utterance !== utterance) return;
        currentSpeech = null;
        if (previewSpeechCredit !== null) renderSelection();
        renderStageSpeech();
      }, 5000);
    }
    if (!pendingSpeech) {
      $('speech-status').textContent = '待機中';
      delete $('speech-status').dataset.speaking;
    }
  };
  utterance.onend = done;
  utterance.onerror = event => { done(); if (!['canceled', 'interrupted'].includes(event.error)) $('engine-status').textContent = '読み上げに失敗しました。音声を選び直し、音量とブラウザの音声再生設定を確認して音声テストを試してください。'; };
  if (preference.engine === 'browser') window.speechSynthesis.speak(utterance);
  else localSpeech.speak(utterance, preference.engine, preference[preference.engine]);
  if (automatic) rememberAutoRead(state.speechHistory, message.user, text);
}

function stop() {
  speechGeneration++;
  localSpeech.cancel();
  clearTimeout(speechDisplayTimer);
  if (supported) window.speechSynthesis.cancel();
  pendingSpeech = 0;
  currentSpeech = null;
  delete $('speech-status').dataset.speaking;
  renderSelection();
  renderStageSpeech();
  $('speech-status').textContent = supported || enginePreferences[active].engine !== 'browser' ? '待機中' : 'ブラウザ非対応';
}

function toggleRule(user, key, platform) {
  const state = states[platform];
  state.rules[user] = { ...userRule(state, user), [key]: !userRule(state, user)[key] };
  saveSetting('users', fromStates('rules'));
  if (platform === active) stop();
  render();
  notify(`${names[platform]}: ${user} の設定を変更しました。`);
}

let usersFilter = 'all';
$('users-search').oninput = renderUsers;
document.querySelectorAll('[data-user-filter]').forEach(button => {
  button.onclick = () => { usersFilter = button.dataset.userFilter; renderUsers(); };
});

function renderUsers() {
  const platform = settingsPlatform;
  const state = states[platform];
  $('users-platform').textContent = names[platform];
  const container = $('user-list');
  container.replaceChildren();
  const all = new Set([...state.seen, ...Object.keys(state.rules)]);
  const labels = { all: 'すべて', hidden: '非表示', muted: '読み上げ除外' };
  document.querySelectorAll('[data-user-filter]').forEach(button => {
    const key = button.dataset.userFilter;
    const count = key === 'all' ? all.size : [...all].filter(user => userRule(state, user)[key]).length;
    button.textContent = `${labels[key]}（${count}）`;
    button.setAttribute('aria-pressed', String(key === usersFilter));
  });
  const query = $('users-search').value.toLowerCase();
  const users = [...all].filter(user => user.toLowerCase().includes(query) && (usersFilter === 'all' || userRule(state, user)[usersFilter]));
  if (!users.length) container.append(make('p', 'empty', all.size ? '条件に合うユーザーはいません。' : 'コメントを受信するとユーザーが表示されます。'));
  for (const user of users) {
    const row = make('div', 'user-row', '');
    const identity = make('div', 'user-identity', '');
    identity.append(make('strong', '', user));
    for (const [key, status] of [['hidden', 'error'], ['muted', 'connecting']]) {
      if (!userRule(state, user)[key]) continue;
      const badge = make('span', 'connection-badge user-state', labels[key]);
      badge.dataset.state = status;
      identity.append(badge);
    }
    row.append(identity);
    for (const [key, label] of [['hidden', '非表示'], ['muted', '読み上げ除外']]) {
      const button = make('button', 'button', userRule(state, user)[key] ? `${label}を解除` : label);
      button.onclick = () => toggleRule(user, key, platform);
      row.append(button);
    }
    container.append(row);
  }
}

function settingsSection(name) {
  for (const key of ['connection', 'speech', 'users', 'backup']) {
    $(`settings-${key}`).hidden = key !== name;
    const button = document.querySelector(`[data-settings-section="${key}"]`);
    if (key === name) button.setAttribute('aria-current', 'true'); else button.removeAttribute('aria-current');
  }
  $('settings-platform-control').hidden = !['speech', 'users'].includes(name) || enabledPlatforms.length < 2;
}
function page(name) {
  $('user-actions').hidePopover();
  document.querySelector('main').dataset.view = name;
  for (const [key, id] of Object.entries({ home: 'home-page', settings: 'preferences-page', studio: 'studio-page', updates: 'updates-page' })) $(id).hidden = key !== name;
  document.querySelectorAll('#app-header [data-page]').forEach(button => {
    const selected = button.dataset.page === name;
    button.classList.toggle('active', selected);
    if (selected) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current');
  });
  document.querySelector('main>header').hidden = name === 'home';
  $('page-title').textContent = { home: '', settings: '設定', studio: '配信デザイン', updates: '更新情報' }[name];
  if (name === 'settings') settingsSection('connection');
  else if (settingsPlatform !== active) selectSettingsPlatform(active);
}
document.querySelectorAll('[data-settings-section]').forEach(button => { button.onclick = () => settingsSection(button.dataset.settingsSection); });
$('settings-platform').onchange = () => selectSettingsPlatform($('settings-platform').value);

function selectSettingsPlatform(platform) {
  if (!enabledPlatforms.includes(platform)) return;
  settingsPlatform = platform;
  $('settings-platform').value = platform;
  $('settings-on-air').textContent = '配信・読み上げ：' + names[active];
  $('test-voice').disabled = platform !== active;
  $('test-voice-help').hidden = platform === active;
  $('read-name').checked = states[platform].readName;
  $('rate').value = states[platform].rate;
  loadVoices();
  renderSpeechSettings();
  renderSpeechOptions();
  renderUsers();
}

function switchPlatform(platform) {
  if (!enabledPlatforms.includes(platform) || active === platform) return;
  $('user-actions').hidePopover();
  stop();
  active = platform;
  const state = states[active];
  document.querySelectorAll('[data-platform]').forEach(button => {
    const selected = button.dataset.platform === active;
    button.classList.toggle('active', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
  $('search').value = filters().search;
  $('auto-speech').checked = state.autoSpeech;
  $('volume').value = state.volume;
  selectSettingsPlatform(platform);
  renderSelection();
  render();
  $('comment-list').scrollTop = $('comment-list').scrollHeight;
}

initializeReader({ settingsStore, active: () => active, save: saveSetting, onMerge(value) {
  $('user-actions').hidePopover();
  merged = value;
  $('search').value = filters().search;
  render();
  $('comment-list').scrollTop = $('comment-list').scrollHeight;
} });
$('output-platform').onchange = () => switchPlatform($('output-platform').value);
document.querySelectorAll('[data-platform]').forEach(button => { button.onclick = () => switchPlatform(button.dataset.platform); });
document.querySelectorAll('[data-page]').forEach(button => { button.onclick = () => page(button.dataset.page); });
$('search').oninput = () => { filters().search = $('search').value; render(); };
document.querySelectorAll('[data-comment-filter]').forEach(button => {
  button.onclick = () => { filters().filter = button.dataset.commentFilter; render(); };
});
for (const [id, key] of [['hide-user', 'hidden'], ['mute-user', 'muted']]) {
  $(id).onclick = () => {
    $('user-actions').hidePopover();
    if (hasCommentUser(states[menuSource].selected)) toggleRule(states[menuSource].selected.user, key, menuSource);
    $('search').focus();
  };
}
$('hide-comment').onclick = () => {
  $('user-actions').hidePopover();
  const state = states[menuSource];
  if (state.selected) {
    state.selected.hidden = true;
    reconcilePinned(state);
    state.selected = null;
    if (menuSource === active) stop();
    renderSelection();
    render();
    notify('このコメントを非表示にしました。');
  }
  $('search').focus();
};
$('pin-comment').onclick = () => {
  if (menuSource !== active) return;
  const state = states[active], message = state.selected;
  if (!message) return;
  const release = state.pinned?.id === String(message.id), replace = !!state.pinned;
  setPinned(state, release ? null : message);
  $('user-actions').hidePopover();
  renderPinned();
  publishComments();
  notify(release ? '固定を解除しました。' : replace ? '固定するコメントを差し替えました。' : 'コメントを固定しました。');
  $('search').focus();
};
function releasePinned() {
  setPinned(states[active], null);
  renderPinned();
  publishComments();
  notify('固定を解除しました。');
  (document.body.classList.contains('talk-mode') ? $('talk-view') : $('search')).focus({ preventScroll: true });
}
$('unpin-comment').onclick = releasePinned;
$('stage-unpin-comment').onclick = releasePinned;
$('read-selected').onclick = () => states[active].selected ? speak(states[active].selected) : notify('コメントを選択してください。');
$('stop-speech').onclick = stop;
function setAutoSpeech(enabled) {
  states[active].autoSpeech = enabled;
  $('auto-speech').checked = enabled;
  saveSetting('autoSpeech', fromStates('autoSpeech'));
  renderSpeechSettings();
  if (!states[active].autoSpeech) stop();
}
$('auto-speech').onchange = () => setAutoSpeech($('auto-speech').checked);
$('stage-auto-speech').onclick = () => setAutoSpeech(!states[active].autoSpeech);
$('read-name').onchange = () => { states[settingsPlatform].readName = $('read-name').checked; };
$('voice').onchange = () => {
  if (settingsPlatform === active) stop();
  const preference = enginePreferences[settingsPlatform];
  if (preference.engine === 'browser') {
    states[settingsPlatform].voice = $('voice').value;
    saveSetting('voices', fromStates('voice'));
  } else { preference[preference.engine] = $('voice').value; saveSetting('speechEngines', enginePreferences); }
  renderSpeechCredits();
};
$('speech-engine').onchange = () => {
  if (settingsPlatform === active) stop();
  enginePreferences[settingsPlatform].engine = $('speech-engine').value;
  saveSetting('speechEngines', enginePreferences);
  loadVoices();
};
$('refresh-voices').onclick = () => loadVoices(true);
$('test-voice').onclick = () => speak({ user: '音声テスト', login: 'pokome_test', text: 'こんにちは。読み上げ音声のテストです。' });
function renderSpeechSettings() {
  const state = states[active];
  $('stage-auto-speech').textContent = `自動読み上げ ${state.autoSpeech ? 'ON' : 'OFF'}`;
  $('stage-auto-speech').setAttribute('aria-checked', String(state.autoSpeech));
  $('volume-value').textContent = `${Math.round(state.volume * 100)}%`;
  $('stage-volume').value = state.volume;
  $('stage-volume-value').textContent = `${Math.round(state.volume * 100)}%`;
  $('rate-value').textContent = `${states[settingsPlatform].rate}×`;
}
function renderSpeechOptions() {
  const options = states[settingsPlatform].speechOptions;
  $('max-length').value = options.maxLength;
  $('user-interval').value = options.userInterval;
  $('skip-urls').checked = options.skipUrls;
  $('skip-duplicates').checked = options.skipDuplicates;
  $('skip-commands').checked = options.skipCommands;
  $('skip-nightbot').checked = options.skipNightbot;
  $('skip-broadcaster').checked = options.skipBroadcaster;
}
function updateSpeechOptions() {
  states[settingsPlatform].speechOptions = normalizeSpeechOptions({
    maxLength: Number($('max-length').value), userInterval: Number($('user-interval').value),
    skipUrls: $('skip-urls').checked, skipDuplicates: $('skip-duplicates').checked,
    skipCommands: $('skip-commands').checked,
    skipNightbot: $('skip-nightbot').checked, skipBroadcaster: $('skip-broadcaster').checked,
  });
  if (settingsPlatform === active) stop();
  states[settingsPlatform].speechHistory = createSpeechHistory();
  saveSetting('speechOptions', fromStates('speechOptions'));
  renderSpeechOptions();
}
for (const id of ['max-length', 'user-interval', 'skip-urls', 'skip-duplicates', 'skip-commands', 'skip-nightbot', 'skip-broadcaster']) {
  $(id).onchange = updateSpeechOptions;
}
$('stage-volume').oninput = () => {
  states[active].volume = Number($('stage-volume').value);
  $('volume').value = states[active].volume;
  renderSpeechSettings();
};
let volumeCloseTimer;
let volumeDragging = false;
function cancelVolumeClose() { clearTimeout(volumeCloseTimer); }
function scheduleVolumeClose() {
  cancelVolumeClose();
  if (volumeDragging) return;
  volumeCloseTimer = setTimeout(() => {
    const popover = $('stage-volume-dialog');
    if (popover.matches(':hover') || $('stage-volume-settings').matches(':hover') || popover.contains(document.activeElement)) return;
    if (popover.matches(':popover-open')) popover.hidePopover();
  }, 300);
}
function openStageVolume() {
  cancelVolumeClose();
  const button = $('stage-volume-settings');
  const popover = $('stage-volume-dialog');
  if (popover.matches(':popover-open')) return;
  popover.showPopover();
  const anchor = button.getBoundingClientRect();
  const panel = popover.getBoundingClientRect();
  popover.style.left = `${Math.max(8, Math.min(anchor.left, window.innerWidth - panel.width - 8))}px`;
  popover.style.top = `${Math.max(8, Math.min(anchor.bottom + 6, window.innerHeight - panel.height - 8))}px`;
}
$('stage-volume-settings').onpointerenter = event => { if (event.pointerType !== 'touch') openStageVolume(); };
$('stage-volume-settings').onpointerleave = scheduleVolumeClose;
$('stage-volume-dialog').onpointerenter = cancelVolumeClose;
$('stage-volume-dialog').onpointerleave = scheduleVolumeClose;
$('stage-volume-dialog').addEventListener('focusout', scheduleVolumeClose);
$('stage-volume').addEventListener('pointerdown', () => { volumeDragging = true; cancelVolumeClose(); });
for (const event of ['pointerup', 'pointercancel']) $('stage-volume').addEventListener(event, () => {
  volumeDragging = false;
  $('stage-volume').blur();
  scheduleVolumeClose();
});
$('stage-volume-settings').onclick = () => { openStageVolume(); $('stage-volume').focus(); };
$('stage-volume-dialog').addEventListener('keydown', event => {
  if (event.key === 'Escape') { event.stopPropagation(); $('stage-volume-settings').focus({ preventScroll: true }); }
});
for (const id of ['volume', 'rate']) $(id).oninput = () => {
  states[id === 'volume' ? active : settingsPlatform][id] = Number($(id).value);
  renderSpeechSettings();
};
function loadBrowserVoices() {
  voices = supported ? window.speechSynthesis.getVoices() : [];
  $('voice').replaceChildren(make('option', '', 'ブラウザの標準音声'));
  $('voice').firstChild.value = '';
  for (const voice of voices.filter(voice => voice.lang.startsWith('ja'))) {
    const option = make('option', '', voice.name);
    option.value = voice.voiceURI;
    $('voice').append(option);
  }
  $('voice').value = states[settingsPlatform].voice;
  if (!$('voice').value) $('voice').value = '';
}
async function loadVoices(refresh = false, chooseDefault = true) {
  const generation = ++voiceLoadGeneration;
  const platform = settingsPlatform;
  const engine = enginePreferences[platform].engine;
  $('speech-engine').value = engine;
  $('refresh-voices').hidden = engine === 'browser';
  $('voice').disabled = engine !== 'browser';
  const status = $('engine-status');
  if (engine === 'browser') { status.textContent = ''; loadBrowserVoices(); renderSpeechCredits(); return; }
  if (refresh && platform === active) engineVoices[engine] = null;
  renderSpeechCredits();
  $('voice').replaceChildren(make('option', '', '声を取得中…'));
  status.textContent = '音声ソフトへ接続中…';
  try {
    if (refresh || !engineVoices[engine]) {
      const response = await fetch('./api/speech/' + engine + '/voices', { signal: AbortSignal.timeout(10000) });
      const data = await response.json();
      const list = normalizeLocalVoices(engine, data?.voices);
      if (!response.ok || !list.length) throw new Error(data?.error || '利用できる声がありません。');
      if (generation !== voiceLoadGeneration) return;
      engineVoices[engine] = list;
    }
    if (generation !== voiceLoadGeneration || settingsPlatform !== platform) return;
    const list = engineVoices[engine];
    // SSE can replace the preference object while the voice request is pending.
    const preference = enginePreferences[platform];
    $('voice').replaceChildren(...list.map(voice => { const option = make('option', '', voice.name); option.value = voice.id; return option; }));
    if (!list.some(voice => voice.id === preference[engine])) {
      if (chooseDefault) {
        preference[engine] = list[0].id;
        saveSetting('speechEngines', enginePreferences);
      } else {
        // A failed default save must not start another automatic write.
        const option = make('option', '', '声を選んでください'); option.value = '';
        $('voice').prepend(option);
      }
    }
    $('voice').value = preference[engine];
    $('voice').disabled = false;
    renderSpeechCredits();
    status.textContent = list.length + '種類の声を取得しました。' + (list.find(voice => voice.id === preference[engine])?.speakerName ? '' : ' 音声名を取得できないため、クレジットと各音声の利用規約を確認してください。');
  } catch (error) {
    if (generation !== voiceLoadGeneration || settingsPlatform !== platform) return;
    if (platform === active) engineVoices[engine] = null;
    renderSpeechCredits();
    $('voice').replaceChildren(make('option', '', '声を取得できません'));
    status.textContent = error.message === 'The operation was aborted due to timeout' ? '接続がタイムアウトしました。音声ソフトを起動して再取得してください。' : error.message + ' 音声ソフトを起動し、読み上げ方式が合っているか確認して「声を再取得」を押してください。';
  }
}
if (supported) {
  loadVoices();
  window.speechSynthesis.addEventListener('voiceschanged', () => { if (enginePreferences[settingsPlatform].engine === 'browser') loadVoices(); });
} else {
  loadVoices();
  $('speech-status').textContent = 'ブラウザ非対応';
}
$('clear').onclick = () => {
  if ((!states[active].messages.length && !states[active].pinned) || !window.confirm(`${names[active]}のコメント履歴をすべて削除し、固定も解除します。元に戻せません。削除しますか？`)) return;
  clearMessages(states[active]); if (active === 'twitch') twitchBadges.clear(); stop(); renderSelection(); render();
};

function renderStageChat() {
  const state = states[active];
  reconcilePinned(state);
  const messages = state.messages.filter(message => !messageHidden(state, message));
  const list = $('stage-chat-list');
  const bottom = list.scrollHeight - list.scrollTop - list.clientHeight < 50;
  renderStageComments(list, messages, studio);
  if (!messages.length) list.append(make('p', 'stage-empty', 'あなたの声を、待っています。'));
  if (bottom) list.scrollTop = list.scrollHeight;
  updateStageCommentVisibility();
  $('stage-count').textContent = `${state.received} COMMENTS`;
  renderPinned();
  publishComments(messages);
}

function renderPinned() {
  const pinned = states[active].pinned;
  renderPinnedComment($('talk-stage'), pinned, studio);
  $('pinned-empty').hidden = !!pinned;
  $('pinned-content').hidden = !pinned;
  $('pinned-user').textContent = pinned ? commentAuthor(pinned) : '';
  $('pinned-text').textContent = pinned ? [eventHeading(pinned.event), eventDetails(pinned.event, pinned.user), pinned.text].filter(Boolean).join(' — ') : '';
  $('unpin-comment').hidden = !pinned;
  $('stage-unpin-comment').hidden = !pinned;
  $('pinned-design-hidden').hidden = !pinned || !talkLayout(designStore.design, shownTalkRatio)?.panels.pinned?.hidden;
}

function publishComments(messages) {
  const state = states[active];
  // Hidden users and comments are filtered here, so they never reach outputs.
  outputPublisher.update({ platform: active, received: state.received,
    messages: messages ?? state.messages.filter(message => !messageHidden(state, message)), pinned: state.pinned });
}

function updateStageCommentVisibility() { markClippedComments($('stage-chat-list')); }
$('stage-chat-list').addEventListener('scroll', updateStageCommentVisibility, { passive: true });
new ResizeObserver(updateStageCommentVisibility).observe($('stage-chat-list'));

function renderSpeechCredits() {
  const preference = enginePreferences[active];
  const credits = speechDisplayCredits(preference, engineVoices[preference.engine], currentSpeech, previewSpeechCredit);
  for (const [id, credit] of [
    ['preview-speech-credit', credits.preview],
    ['stage-speech-credit', credits.stage],
  ]) {
    $(id).textContent = credit;
    $(id).hidden = !credit;
  }
  stageCredit = credits.stage;
  publishSpeech();
}
function publishSpeech() { outputPublisher.speech({ speech: currentSpeech, credit: stageCredit }); }

function renderStageSpeech() {
  renderSpeechCredits();
  $('stage-speech-status').textContent = currentSpeech?.speaking ? '読み上げ中' : '待機中';
  $('stage-speech-user').textContent = currentSpeech?.user || '';
  $('stage-speech-text').textContent = currentSpeech?.text || '次のコメントを待っています。';
  $('stage-speech-text').closest('.stage-speech').dataset.speaking = String(!!currentSpeech?.speaking);
  publishSpeech();
}

function renderTalkAppearance() {
  renderStageAppearance($('talk-stage'), resolveStudioImages(studio), undefined,
    { actorImage: talkActorImage(designStore.design, shownTalkRatio) });
}
function renderStudio() {
  renderTalkAppearance();
  $('studio-list-count').value = historyLimit;
  $('history-limit-label').textContent = `サービスごとに直近${historyLimit}件 · ユーザー名・コメントから操作`;
  outputPanel?.refresh();
}

function enterTalk(fromHistory = false) {
  if (document.body.classList.contains('talk-mode')) return;
  if (fromHistory !== true) history.pushState({ ...history.state, pokomeTalk: true }, '');
  $('talk-view').hidden = false; $('talk-controls').hidden = false;
  talkView.scale();
  document.body.classList.add('talk-mode');
  renderStageChat();
  $('stage-chat-list').scrollTop = $('stage-chat-list').scrollHeight;
  updateStageCommentVisibility();
  renderStageSpeech();
  // Move focus to the canvas so controls disappear for screen capture.
  $('talk-view').setAttribute('tabindex', '-1');
  $('talk-view').focus({ preventScroll: true });
}
function leaveTalk(fromHistory = false) {
  if (!document.body.classList.contains('talk-mode')) return;
  if (fromHistory !== true && history.state?.pokomeTalk) history.back();
  if ($('stage-connection-dialog').open) $('stage-connection-dialog').close();
  if ($('stage-volume-dialog').matches(':popover-open')) $('stage-volume-dialog').hidePopover();
  document.body.classList.remove('talk-mode');
  $('talk-view').hidden = true; $('talk-controls').hidden = true;
  page('home');
  $('enter-talk').focus({ preventScroll: true });
}
// A reload while talking leaves a talk history entry behind. Without clearing
// it, leaving talk mode later goes back to that entry and re-enters talk mode.
if (history.state?.pokomeTalk) history.replaceState({ ...history.state, pokomeTalk: false }, '');
window.addEventListener('popstate', () => {
  if (history.state?.pokomeTalk) enterTalk(true);
  else leaveTalk(true);
});
$('enter-talk').onclick = enterTalk;
$('leave-talk').onclick = leaveTalk;
function focusConnection() {
  const input = $(active + '-channel');
  if (input.getClientRects().length && !input.disabled) input.focus();
  else if (active === 'youtube' && !$('youtube-login').hidden && !$('youtube-login').disabled) $('youtube-login').focus();
  else if (!$(active + '-connection-toggle').hidden) $(active + '-connection-toggle').focus();
  else $(active + '-connect-form').closest('section').focus();
}
let connectionPanelOrigin;
$('stage-connection').onclick = () => {
  const panel = $(active + '-connect-form').closest('section');
  connectionPanelOrigin = document.createComment('connection panel');
  panel.before(connectionPanelOrigin);
  $('stage-connection-content').append(panel);
  $('stage-connection-title').textContent = names[active] + ' 接続設定';
  $('stage-connection-dialog').showModal();
  focusConnection();
};
$('close-stage-connection').onclick = () => $('stage-connection-dialog').close();
$('stage-connection-dialog').addEventListener('close', () => {
  const panel = $('stage-connection-content').firstElementChild;
  if (panel && connectionPanelOrigin) connectionPanelOrigin.replaceWith(panel);
  connectionPanelOrigin = null;
  if (document.body.classList.contains('talk-mode')) $('stage-connection').focus({ preventScroll: true });
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && document.body.classList.contains('talk-mode') && !$('stage-connection-dialog').open) leaveTalk();
});
document.querySelectorAll('[data-stage-platform]').forEach(button => {
  button.onclick = () => switchPlatform(button.dataset.stagePlatform);
});

// The history limit is personal and remains separate from the design.
function applyHistoryLimit(value, persist = true) {
  historyLimit = normalizeHistoryLimit(value);
  if (persist) saveSetting('historyLimit', historyLimit);
  for (const state of Object.values(states)) {
    state.historyLimit = historyLimit;
    if (state.messages.length > historyLimit) state.messages.splice(0, state.messages.length - historyLimit);
  }
  renderStudio();
  render();
}
$('studio-list-count').onchange = () => applyHistoryLimit(Number($('studio-list-count').value));
renderStudio();
renderStageSpeech();

const samples = {
  twitch: [['minto_0123', 'ぽこめちゃん、はじめまして！いつも配信楽しみにしてます！'], ['sakura_pink', '今日も配信ありがとう 🌸'], ['nekotan_22', 'こんばんは〜！'], ['game_lover', 'このステージの雰囲気、すごく好き'], ['yuki_4649', '音声ちゃんと聞こえてるよ！'], ['tanaka2525', 'ナイスプレイ！！'], ['mochi_chan', 'お茶飲みながら、のんびり見てます 🍵'], ['harupeko', 'そのキャラクターかわいい！'], ['ao_ooo', '初見です！よろしくお願いします'], ['kana_night', 'きょうもおつかれさま ♡'], ['minto_0123', '次のステージも楽しみ！'], ['sakura_pink', '888888 👏']],
  youtube: [['しろくま', 'こんばんは、間に合った！'], ['こはる', 'マイクの音いい感じです'], ['ソラ', '今日の一曲、なににする？']],
  kick: [['kick_viewer', 'Kickからこんにちは！'], ['green_leaf', 'こちらのチャットも見えてるよ 🌿'], ['minto_0123', 'Kickのコメントはここに届きます。']],
};
$('demo').onclick = () => {
  if (states[active].status !== 'デモモード') { notify('実接続中はデモコメントを追加できません。'); return; }
  add(active, ...samples[active][states[active].sampleIndex++ % samples[active].length]);
};

const connections = {};
const youtubeIds = new Set();
function receiveYouTube({ messages, removed = [], banned = [] }, initial) {
  const state = states.youtube;
  const deleted = message => message && (removed.includes(message.providerId) || banned.includes(message.login));
  if (removed.length || banned.length) {
    state.messages = state.messages.filter(message => !deleted(message));
    if (deleted(state.selected)) { state.selected = null; $('user-actions').hidePopover(); }
    if (deleted(state.pinnedSource)) setPinned(state, null);
    if (active === 'youtube') stop();
  }
  for (const item of messages) {
    if (!item?.id || youtubeIds.has(item.id) || removed.includes(item.id) || banned.includes(item.login)) continue;
    youtubeIds.add(item.id);
    if (youtubeIds.size > 600) youtubeIds.delete(youtubeIds.values().next().value);
    add('youtube', item.user, item.text, item.createdAt, item.login, !initial, item, true);
  }
  if (messages.length || removed.length || banned.length) renderIncoming('youtube');
}

async function connectChannel(platform, channel) {
  if (platform === 'youtube') {
    channel = youtubeVideoId(channel);
    if (!channel) { notify('YouTubeの配信URLか動画IDを確認してください。'); return; }
    youtubeIds.clear();
  }
  if (platform === 'twitch' && !validChannel(platform, channel)) { notify('チャンネル名を確認してください。'); return; }
  clearMessages(states[platform]);
  states[platform].seen.clear();
  states[platform].received = 0;
  states[platform].speechHistory = createSpeechHistory();
  if (platform === active) { stop(); renderSelection(); render(); }
  const options = platform === 'kick' ? { port: $('kick-port').valueAsNumber, password: $('kick-password').value } : {};
  if (platform === 'kick') $('kick-password').value = '';
  await connections[platform].connect(channel, options);
}
for (const platform of enabledPlatforms) {
  $(`${platform}-channel`).value = savedConnections[platform];
  connections[platform] = new ChatConnection(platform, {
    onStatus(status, channel) {
      if (platform === 'twitch') { if (status === '接続準備中') twitchBadges.connect(); else if (status !== '接続中') twitchBadges.disconnect(); }
      states[platform].status = status;
      states[platform].channel = channel;
      if (merged) render(); else renderConnection();
    },
    onBatch: receiveYouTube,
    onMessage(message) { add(platform, message.user, message.text, message.createdAt, message.login, true, platform === 'twitch' ? message : {}); },
    onRoomId: roomId => { if (platform === 'twitch') twitchBadges.setRoomId(roomId); },
    onConnected(channel) {
      savedConnections[platform] = channel;
      saveSetting('connections', savedConnections);
      $(`${platform}-channel`).value = channel;
      renderConnection();
    },
  });
  $(`${platform}-connect-form`).onsubmit = async event => {
    event.preventDefault();
    if (['接続中', '接続準備中'].includes(states[platform].status)) { connections[platform].disconnect(); return; }
    const channel = $(`${platform}-channel`).value.trim();
    await connectChannel(platform, channel);
  };
}
$('youtube-setup').onclick = () => {
  page('settings');
  $('youtube-guide').open = true;
  $('youtube-guide').querySelector('summary').focus();
};
initializeYouTube({ subscribe: settingsStore.subscribeYouTube, notify, onLogout() {
  connections.youtube.disconnect();
  youtubeIds.clear();
  clearMessages(states.youtube);
  states.youtube.seen.clear();
  states.youtube.received = 0;
  if (active === 'youtube') stop();
  $('user-actions').hidePopover();
  renderSelection(); render();
} });
function clock() {
  $('clock').textContent = new Date().toLocaleString('ja-JP', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}
clock();
setInterval(clock, 30000);
for (const platform of Object.keys(states)) {
  for (const [user, text] of samples[platform]) add(platform, user, text, undefined, user, false);
  states[platform].selected = states[platform].messages[0];
}
renderSelection();
$('auto-speech').checked = states[active].autoSpeech;
renderSpeechSettings();
renderSpeechOptions();
render();
const themeEditor = initializeTheme(designStore, talkStage);
// The talk screen may switch ratio before the preview exists; it catches up when created.
let showLiveOverlays = () => {};
const workspaceEditor = initializeWorkspace(designStore, { talk: talkStage, talkView, onTalkRatioChange: ratio => {
  shownTalkRatio = ratio; renderTalkAppearance(); showLiveOverlays();
} });
const designPreview = initializeDesignPreview({ designStore, live: talkStage,
  getLiveRatio: () => workspaceEditor.talkRatio(),
});
talkView.ready.then(ready => {
  if (!ready) return;
  themeEditor.reflectTheme(designStore.design.theme); workspaceEditor.reload();
  renderStudio(); designPreview.showLive(); renderStageChat(); renderStageSpeech();
});
// The design store's change event refreshes the page after a reset.
initializeCustomization({ designStore });
$('stage-design-edit').onclick = () => designPreview.openEditor();
showLiveOverlays = designPreview.showLive;
outputPanel = initializeOutputPanel({ settingsStore, designStore, publisher: outputPublisher, getStudio: () => studio, openEditor: () => designPreview.openEditor() });
initializeDesignPresets({ designStore, designPreview });
function reflectSettings(detail) {
  const value = settingsStore.settings;
  const fields = detail.fields;
  $('settings-warning').textContent = settingsStore.warning;
  $('settings-warning').hidden = !settingsStore.warning;
  if (!fields.length) return;
  if (fields.includes('reader')) reader = value.reader;
  const activeState = states[active];
  const editingVoiceChanged = fields.includes('voices') && states[settingsPlatform].voice !== value.voices[settingsPlatform];
  const editingEngineChanged = fields.includes('speechEngines') && JSON.stringify(enginePreferences[settingsPlatform]) !== JSON.stringify(value.speechEngines[settingsPlatform]);
  const voiceChanged = fields.includes('voices') && activeState.voice !== value.voices[active];
  const engineChanged = fields.includes('speechEngines') && JSON.stringify(enginePreferences[active]) !== JSON.stringify(value.speechEngines[active]);
  const optionsChanged = fields.includes('speechOptions') && JSON.stringify(activeState.speechOptions) !== JSON.stringify(value.speechOptions[active]);
  const usersChanged = fields.includes('users') && JSON.stringify(activeState.rules) !== JSON.stringify(value.users[active]);
  const speechDisabled = fields.includes('autoSpeech') && activeState.autoSpeech && !value.autoSpeech[active];
  if (fields.includes('connections')) {
    const next = readSavedConnections(value);
    for (const platform of enabledPlatforms) {
      if (savedConnections[platform] === next[platform]) continue;
      savedConnections[platform] = next[platform];
      $(platform + '-channel').value = next[platform];
      if (platform === 'youtube') $('youtube-broadcasts').value = next[platform];
    }
  }
  for (const platform of Object.keys(states)) {
    const state = states[platform];
    if (fields.includes('autoSpeech')) state.autoSpeech = value.autoSpeech[platform];
    if (fields.includes('voices')) state.voice = value.voices[platform];
    if (fields.includes('speechEngines')) enginePreferences[platform] = value.speechEngines[platform];
    if (fields.includes('speechOptions')) {
      if (JSON.stringify(state.speechOptions) !== JSON.stringify(value.speechOptions[platform])) state.speechHistory = createSpeechHistory();
      state.speechOptions = value.speechOptions[platform];
    }
    if (fields.includes('users')) {
      state.rules = Object.assign(Object.create(null), value.users[platform]);
      reconcilePinned(state);
    }
  }
  if (voiceChanged || engineChanged || optionsChanged || usersChanged || speechDisabled) stop();
  if (fields.includes('historyLimit')) applyHistoryLimit(value.historyLimit, false);
  if (fields.includes('setupComplete')) $('setup-reminder').hidden = value.setupComplete;
  $('auto-speech').checked = states[active].autoSpeech;
  if (editingVoiceChanged || editingEngineChanged) loadVoices(false, !detail.failed);
  renderSpeechSettings(); renderSpeechOptions(); render();
}
settingsStore.subscribe(reflectSettings);
const bootSettings = settingsStore.settings;
reflectSettings({ fields: SETTINGS_FIELDS.filter(field => JSON.stringify(savedSettings[field]) !== JSON.stringify(bootSettings[field])) });
// Reflect only the confirmed design after a replacement or an external change.
designStore.subscribe(detail => {
  studio = designStore.design.studio;
  twitchBadges.setEnabled(studio.commentBadges);
  themeEditor.reflectTheme(designStore.design.theme);
  workspaceEditor.reload();
  designPreview.reload(detail);
  outputPanel.reload();
  renderStudio(); render();
});
if (designStore.warning) notify(designStore.warning);
window.addEventListener('beforeunload', () => {
  twitchBadges.close();
  settingsStore.close();
  outputPublisher.close();
  stop();
  for (const connection of Object.values(connections)) connection.disconnect(false);
});

$('open-setup').onclick = () => $('setup-dialog').showModal();
$('close-setup').onclick = () => $('setup-dialog').close();
$('setup-connect').onclick = () => { $('setup-dialog').close(); page('home'); focusConnection(); };
$('setup-test-voice').onclick = () => {
  $('setup-dialog').close();
  page('settings'); settingsSection('speech');
  $('test-voice').scrollIntoView({ block: 'center' });
  $('test-voice').focus();
  $('test-voice').click();
};
$('setup-voice').onclick = () => { $('setup-dialog').close(); page('settings'); settingsSection('speech'); $('voice').focus(); };
$('complete-setup').onclick = () => { saveSetting('setupComplete', true); $('setup-reminder').hidden = true; $('setup-dialog').close(); };
$('setup-reminder').hidden = settingsStore.settings.setupComplete;
$('start-setup').onclick = () => $('setup-dialog').showModal();
$('backup-settings').onclick = () => {
  try {
    const url = URL.createObjectURL(new Blob([JSON.stringify(exportSettings(settingsStore.settings), null, 2)], { type: 'application/json' }));
    const link = document.createElement('a'); link.href = url; link.download = 'pokome-settings.json'; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) { $('backup-status').textContent = error.message; }
};
let pendingSettings = null;
$('restore-settings').onchange = async event => {
  pendingSettings = null; $('confirm-restore').disabled = true;
  try {
    const file = event.target.files[0]; if (!file) return;
    if (file.size > MAX_SETTINGS_FILE_BYTES) throw new Error('設定ファイルは12MB以下にしてください。');
    const text = await file.text(), settings = parseSettings(text);
    const backup = JSON.parse(text);
    const legacy = backup.version === 1 && LEGACY_APPEARANCE_KEYS.some(key => Object.hasOwn(backup.settings, key));
    pendingSettings = settings;
    $('backup-status').textContent = '現在の接続先・音声・ユーザー設定・一覧表示・履歴件数・初回案内・配信出力の背景を置き換えます。'
      + (backup.version === 1 ? '旧版に含まれていない初回案内と配信出力の背景は標準に戻します。' : '')
      + (legacy ? '古い見た目・画像・配置は復元しません。' : '')
      + '見た目はcustomizationフォルダーのまま変わりません。「復元する」で適用します。';
    $('confirm-restore').disabled = false;
  } catch (error) { $('backup-status').textContent = '読み込めませんでした。' + error.message; }
};
$('confirm-restore').onclick = async () => {
  if (!pendingSettings) return;
  const settings = pendingSettings;
  $('confirm-restore').disabled = true;
  try {
    stop();
    await restoreSettings(settingsStore, settings); location.reload();
  } catch (error) {
    $('confirm-restore').disabled = false;
    $('backup-status').textContent = `復元できませんでした。${error.message}`;
  }
};
