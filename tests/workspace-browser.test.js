import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../server.js';

import { closeBrowser, openOutputSettings, openSettings, chromium, executablePath, browserAvailable, waitForDesign, appReady, blockExternalFonts, saveStudio, readDesign, applyInEditor, editorThemeCSS, editorTarget, temporaryDataDirectory, readSettings, saveSetting, waitForSettings, talkStage } from './browser-support.js';

// Each server gets its own customization folder, never the repository's.
const folders = [];
after(() => Promise.all(folders.map(folder => rm(folder, { recursive: true, force: true }))));
const scratch = async () => { const folder = await mkdtemp(join(tmpdir(), 'pokome-workspace-')); folders.push(folder); return folder; };

test('workspace edits, persistence, protected recovery and design roundtrip', { skip: !browserAvailable }, async t => {
  const browser = await chromium.launch({ headless: true, executablePath });
  const server = createServer({ dataDirectory: await temporaryDataDirectory(t), customizationDirectory: await scratch() });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); await blockExternalFonts(page);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`); await appReady(page);
    // The home speech panel is an operating view; the design editor previews the stage look.
    const homeSpeechLook = () => page.evaluate(() => {
      const panel = getComputedStyle(document.querySelector('#preview-text').parentElement);
      return [panel.backgroundColor, panel.backgroundImage, panel.color];
    });
    const plainLook = await homeSpeechLook();
    for (const style of ['panel', 'bubble', 'image']) {
      await saveStudio(`http://127.0.0.1:${server.address().port}`, { speechStyle: style, speechBackground: '#ff0000' });
      await talkStage(page).locator(`.stage-speech[data-style="${style}"]`).waitFor({ state: 'attached' });
      assert.deepEqual(await homeSpeechLook(), plainLook, `${style}: home speech panel keeps the operating look`);
    }
    for (const id of ['studio-title', 'studio-subtitle', 'studio-footer', 'studio-speech-title']) assert.equal(await page.locator(`#${id}`).count(), 0);
    await page.locator('#enter-talk').click();
    await page.locator('#stage-connection').click();
    assert.equal(await talkStage(page).locator('#talk-stage').isVisible(), true);
    assert.equal(await page.locator('#stage-connection-dialog').isVisible(), true);
    assert.equal(await page.locator('#twitch-channel').evaluate(element => element === document.activeElement), true);
    await page.locator('#close-stage-connection').click();
    const titleBox = await talkStage(page).locator('#stage-title').boundingBox();
    const subtitleBox = await talkStage(page).locator('#stage-subtitle').boundingBox();
    assert.ok(subtitleBox.y >= titleBox.y + titleBox.height, 'subtitle stays below the title');
    const exitBox = await page.locator('#leave-talk').boundingBox();
    assert.ok(exitBox.x >= 0 && exitBox.y >= 0 && exitBox.height >= 44, 'exit control remains reachable above the scaled stage');
    const hintBox = await page.locator('.stage-exit-hint').boundingBox();
    assert.ok(hintBox.y >= exitBox.y + exitBox.height, 'Escape hint is below the exit button');
    const statusBox = await page.locator('#stage-connection').boundingBox();
    const switchBox = await page.locator('.stage-switch').boundingBox();
    assert.ok(Math.abs(statusBox.y + statusBox.height / 2 - switchBox.y - switchBox.height / 2) < 2, 'connection status and service switches share a row');
    const wavePosition = await talkStage(page).locator('.stage-wave').boundingBox();
    assert.equal(await page.locator('#stage-volume').isVisible(), false);
    await page.getByRole('button', { name: '読み上げの音量設定', exact: true }).click();
    await page.locator('#stage-volume').fill('0.4');
    await page.locator('#stage-volume').dispatchEvent('input');
    assert.equal(await page.locator('#stage-volume-value').textContent(), '40%');
    assert.equal(await page.locator('#volume').inputValue(), '0.4');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#stage-volume-dialog').isVisible(), false);
    await talkStage(page).locator('#stage-title').hover();
    await page.locator('#stage-volume-settings').hover();
    assert.equal(await page.locator('#stage-volume-dialog').isVisible(), true);
    assert.equal(await page.locator('#stage-volume').evaluate(element => getComputedStyle(element).writingMode), 'vertical-lr');
    await page.locator('#stage-volume').hover();
    assert.equal(await page.locator('#stage-volume-dialog').isVisible(), true);
    await talkStage(page).locator('#stage-title').hover();
    await page.locator('#stage-volume-dialog').waitFor({ state: 'hidden' });
    await page.locator('#stage-volume-settings').hover();
    await talkStage(page).locator('#stage-title').click();
    assert.equal(await page.locator('#stage-volume-dialog').isVisible(), false);
    assert.equal(await talkStage(page).locator('#talk-stage').isVisible(), true);
    await talkStage(page).locator('#stage-speech-status').evaluate(element => { element.textContent = '読み上げ中'; });
    assert.deepEqual(await talkStage(page).locator('.stage-wave').boundingBox(), wavePosition);
    await talkStage(page).locator('#stage-speech-status').evaluate(element => { element.textContent = '待機中'; });
    const initialCount = await talkStage(page).locator('.stage-comment').count();
    const canvas = page.locator('#design-preview-editor');
    async function editTalk(steps) {
      await page.locator('#stage-design-edit').click(); await canvas.locator('#apply-design:not(:disabled)').waitFor();
      await steps(canvas); await canvas.locator('#apply-design').click(); await canvas.locator('#design-dialog').waitFor({ state: 'hidden' });
    }
    assert.equal(await page.locator('#stage-font-plus,#stage-comment-settings,.stage-edit-pencil').count(), 0);
    for (const style of ['anonymous', 'inline', 'compact', 'stacked']) {
      await editTalk(async editor => { await editorTarget(editor, 'chat'); await editor.locator('#draft-commentStyle').selectOption(style); });
      assert.equal((await readDesign(new URL(page.url()).origin)).studio.commentStyle, style);
      if (style === 'anonymous') {
        assert.equal(await talkStage(page).locator('#stage-speech-user').evaluate(element => getComputedStyle(element).display), 'none');
        assert.equal(await talkStage(page).locator('.stage-comment strong').first().evaluate(element => getComputedStyle(element).display), 'none');
      }
      if (style === 'inline') assert.equal(await talkStage(page).locator('.stage-comment').first().evaluate(element => getComputedStyle(element).display), 'flex');
      if (style === 'compact') assert.equal(await talkStage(page).locator('.stage-comment p').first().evaluate(element => getComputedStyle(element).whiteSpace), 'nowrap');
      assert.equal(await talkStage(page).locator('.stage-comment').count(), initialCount);
    }
    const initialSize = await talkStage(page).locator('.stage-comment p').first().evaluate(element => parseFloat(getComputedStyle(element).fontSize));
    await editTalk(async editor => { await editorTarget(editor, 'chat'); await editor.locator('#draft-fontSize').fill(String(initialSize + 2)); });
    assert.equal(await talkStage(page).locator('.stage-comment p').first().evaluate(element => getComputedStyle(element).fontSize), (initialSize + 2) + 'px');
    await editTalk(async editor => { await editorTarget(editor, 'chat'); await editor.locator('#draft-fontSize').fill(String(initialSize)); });
    await talkStage(page).locator('#stage-chat-list').evaluate(list => {
      list.style.flex = 'none';
      list.style.height = `${list.firstElementChild.getBoundingClientRect().height + 20}px`;
      list.scrollTop = 10;
      list.dispatchEvent(new Event('scroll'));
    });
    assert.equal(await talkStage(page).locator('.stage-comment').first().evaluate(element => getComputedStyle(element).visibility), 'hidden');
    await talkStage(page).locator('#stage-chat-list').evaluate(list => { list.scrollTop = 0; list.dispatchEvent(new Event('scroll')); });
    assert.equal(await talkStage(page).locator('.stage-comment').first().evaluate(element => getComputedStyle(element).visibility), 'visible');
    await talkStage(page).locator('#stage-chat-list').evaluate(list => { list.style.removeProperty('flex'); list.style.removeProperty('height'); });
    for (const [id, target, key] of [['stage-title', 'header', 'title'], ['stage-subtitle', 'header', 'subtitle'], ['stage-footer-text', 'footer', 'footer'], ['stage-speech-title', 'speech', 'speechTitle']]) {
      await editTalk(async editor => { await editorTarget(editor, target); await editor.locator('#draft-' + key).fill('<新しい' + key + '>'); });
      assert.equal(await talkStage(page).locator('#' + id).textContent(), '<新しい' + key + '>');
      assert.equal((await readDesign(new URL(page.url()).origin)).studio[key], '<新しい' + key + '>');
    }
    await page.locator('#stage-design-edit').click(); await canvas.locator('#apply-design:not(:disabled)').waitFor();
    await page.keyboard.press('Escape'); await canvas.locator('#design-dialog').waitFor({ state: 'hidden' });
    assert.equal(await talkStage(page).locator('#talk-stage').isVisible(), true);
    await page.keyboard.press('Escape');
    await page.reload(); await appReady(page);
    assert.equal(await talkStage(page).locator('#stage-title').textContent(), '<新しいtitle>');
    await page.locator('[data-page="settings"]').click();
    await page.locator('#studio-list-count').fill('3');
    await page.locator('#studio-list-count').dispatchEvent('change');
    await page.locator('[data-page="home"]').click();
    await page.locator('#enter-talk').click();
    assert.equal(await talkStage(page).locator('.stage-comment').count(), 3);
    await page.keyboard.press('Escape');
    await page.locator('[data-page="home"]').click();
    assert.equal(await page.locator('#workspace-editor,#layout-session,[data-layout-handle]').count(), 0);
    await page.locator('[data-page="studio"]').click();
    await applyInEditor(page, async canvas => { await editorTarget(canvas, 'header'); await canvas.locator('#panel-hidden').check(); });
    await page.locator('[data-page="home"]').click(); await page.locator('#enter-talk').click();
    await talkStage(page).locator('.stage-header').waitFor({ state: 'hidden' });
    await page.keyboard.press('Escape');
    await page.locator('[data-page="studio"]').click();
    await applyInEditor(page, async editor => { await editorThemeCSS(editor); await editor.locator('#draft-css').fill('.pokome-workspace .pokome-panel { border-radius: 3px; }'); });
    assert.match(await page.locator('#pokome-user-theme').textContent(), /border-radius: 3px/);
    await applyInEditor(page, async editor => {
      await editorThemeCSS(editor);
      assert.equal(await editor.locator('#draft-css-file').getAttribute('accept'), '.css,text/css');
      await editor.locator('#draft-css-file').setInputFiles({ name: 'theme.css', mimeType: 'text/css', buffer: Buffer.from('.pokome-workspace { color: rgb(1, 2, 3); }') });
      await page.waitForFunction(() => document.querySelector('#design-preview-editor').shadowRoot.getElementById('draft-css').value.includes('rgb(1, 2, 3)'));
    });
    await page.waitForFunction(() => document.querySelector('#pokome-user-theme').textContent.includes('rgb(1, 2, 3)'));
    // Talk layout and theme roundtrip through the folder; home stays responsive.
    const base = `http://127.0.0.1:${server.address().port}`;
    const saved = await waitForDesign(base, design => design.theme.includes('rgb(1, 2, 3)') && design.ratios['16:9']?.layout?.panels.header.hidden === true);
    assert.equal(await page.evaluate(() => localStorage.getItem('pokome-workspace-v1')), null);
    assert.equal(await page.locator('#design-export').count(), 0, 'the old design file export is gone');
    await page.reload(); await appReady(page);
    assert.match(await page.locator('#pokome-user-theme').textContent(), /rgb\(1, 2, 3\)/);
    assert.equal(await talkStage(page).locator('.stage-header').evaluate(element => element.style.display), 'none');
    assert.equal(await page.locator('.comments').evaluate(element => element.style.left), '');
    assert.deepEqual((await waitForDesign(base, () => true)).ratios['16:9'].layout, saved.ratios['16:9'].layout);
    assert.deepEqual(errors, []);
  } finally {
    await closeBrowser(browser);
    await new Promise(resolve => server.close(resolve));
  }
});


test('home connection cards use entered channels independently and validate missing channels', { skip: !browserAvailable }, async t => {
  const browser = await chromium.launch({ headless: true, executablePath });
  const server = createServer({ dataDirectory: await temporaryDataDirectory(t), customizationDirectory: await scratch() });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); await blockExternalFonts(page);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      window.testSockets = [];
      window.WebSocket = class {
        constructor(url) { this.url = url; window.testSockets.push(this); }
        send() {}
        close() { this.closed = true; }
      };
    });
    const base = 'http://127.0.0.1:' + server.address().port;
    await saveSetting(base, 'connections', { twitch: 'saved_channel', kick: 'saved-kick' });
    await page.goto('http://127.0.0.1:' + server.address().port); await appReady(page);
    await page.locator('#twitch-channel').fill('edited_channel');
    await page.getByRole('button', { name: 'Twitchに接続', exact: true }).click();
    assert.equal(await page.locator('#twitch-tab-channel').textContent(), '#edited_channel');
    assert.equal(await page.locator('#twitch-connection-toggle').textContent(), '切断');
    assert.equal(await page.locator('#kick-connection-toggle').textContent(), '接続する');
    await page.getByRole('button', { name: 'Twitchを切断', exact: true }).click();
    assert.equal(await page.locator('#twitch-connection-toggle').textContent(), '接続する');
    assert.equal(await page.evaluate(() => window.testSockets[0].closed), true);
    await page.getByRole('button', { name: 'Twitchに接続', exact: true }).click();
    await page.evaluate(() => window.testSockets[1].onmessage({ data: ':server 366 user #edited_channel :End of names' }));
    assert.equal(await page.locator('#twitch-tab-status').textContent(), '接続済み');
    await page.getByRole('button', { name: 'Kickに接続', exact: true }).click();
    await page.waitForFunction(() => window.testSockets.length === 3);
    assert.equal(await page.locator('#kick-tab-channel').textContent(), '#saved-kick');
    await page.getByRole('button', { name: 'Kickを切断', exact: true }).click();
    assert.equal(await page.locator('#twitch-tab-status').textContent(), '接続済み');
    await page.evaluate(() => window.testSockets[1].onerror());
    assert.equal(await page.locator('#twitch-connection-toggle').textContent(), '接続する');
    await waitForSettings(base, settings => settings.connections.twitch === 'edited_channel');
    await saveSetting(base, 'connections', { twitch: '', kick: '' });
    // A missing channel remains on the home card and native validation focuses its input.
    const freshPage = await browser.newPage(); await blockExternalFonts(freshPage);
    await freshPage.goto('http://127.0.0.1:' + server.address().port); await appReady(freshPage);
    await freshPage.getByRole('button', { name: 'Twitchに接続', exact: true }).click();
    assert.equal(await freshPage.locator('#home-page').isVisible(), true);
    assert.equal(await freshPage.locator('#twitch-channel').evaluate(element => element === document.activeElement), true);
    assert.deepEqual(errors, []);
  } finally {
    await closeBrowser(browser);
    await new Promise(resolve => server.close(resolve));
  }
});


test('local engines select voices, play synchronized previews, stop and persist per platform', { skip: !browserAvailable }, async t => {
  const browser = await chromium.launch({ headless: true, executablePath });
  const uuid = '3c37646f-3881-5374-2a83-149267990abc';
  const server = createServer({ dataDirectory: await temporaryDataDirectory(t), customizationDirectory: await scratch(), fetchImpl: async url => {
    if (url.endsWith('/speakers') && url.includes(':50021')) return Response.json([{ name: 'ボイステスト', styles: [{ id: 3, name: 'ノーマル' }] }]);
    if (url.endsWith('/v1/speakers')) return Response.json([{ speakerName: '声色テスト', speakerUuid: uuid, styles: [{ styleId: 0, styleName: 'れいせい' }] }]);
    if (url.includes('/audio_query?')) return Response.json({ accent_phrases: [] });
    return new Response(Buffer.from('RIFF0000WAVEdata'));
  } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const page = await browser.newPage(); await blockExternalFonts(page); const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      window.testAudio = [];
      window.Audio = class {
        constructor() { window.testAudio.push(this); }
        play() { this.onplaying(); return Promise.resolve(); }
        pause() { this.paused = true; }
        removeAttribute() {}
      };
    });
    await page.goto('http://127.0.0.1:' + server.address().port); await appReady(page);
    await openSettings(page, 'speech');
    await page.locator('#speech-engine').selectOption('voicevox');
    await page.waitForFunction(() => !document.querySelector('#voice').disabled);
    assert.equal(await page.locator('#voice').inputValue(), '3');
    await page.locator('#test-voice').click();
    await page.waitForFunction(() => document.querySelector('#speech-status').textContent === '読み上げ中');
    assert.equal(await talkStage(page).locator('#stage-speech-text').textContent(), 'こんにちは。読み上げ音声のテストです。');
    await page.locator('[data-page="home"]').click();
    await page.locator('#stop-speech').click();
    assert.equal(await page.locator('#speech-status').textContent(), '待機中');
    assert.equal(await page.evaluate(() => window.testAudio[0].paused), true);
    await openSettings(page, 'speech');
    await page.locator('#settings-platform').selectOption('kick');
    assert.equal(await page.locator('#speech-engine').inputValue(), 'browser');
    await page.locator('#speech-engine').selectOption('coeiroink');
    await page.waitForFunction(() => !document.querySelector('#voice').disabled);
    assert.equal(await page.locator('#voice').inputValue(), uuid + ':0');
    assert.equal(await page.locator('#output-platform').inputValue(), 'twitch');
    assert.equal(await page.locator('#test-voice').isDisabled(), true);
    await page.locator('[data-page=home]').click();
    await page.locator('#output-platform').selectOption('kick');
    await openSettings(page, 'speech');
    await page.locator('#test-voice').click();
    await page.waitForFunction(() => document.querySelector('#speech-status').textContent === '読み上げ中');
    await page.locator('[data-page=home]').click();
    await page.locator('#output-platform').selectOption('twitch');
    assert.equal(await page.locator('#speech-engine').inputValue(), 'voicevox');
    assert.equal(await page.locator('#speech-status').textContent(), '待機中');
    await waitForSettings(new URL(page.url()).origin, settings => settings.speechEngines.twitch.voicevox === '3' && settings.speechEngines.kick.coeiroink === uuid + ':0');
    await page.reload(); await appReady(page); await openSettings(page, 'speech'); await page.waitForFunction(() => !document.querySelector('#voice').disabled);
    assert.equal(await page.locator('#speech-engine').inputValue(), 'voicevox');
    assert.equal(await page.locator('#voice').inputValue(), '3');
    await page.route('**/api/speech/voicevox/voices', route => route.fulfill({ status: 502, json: { error: '音声ソフトを起動してください。' } }));
    await page.locator('#refresh-voices').click();
    await page.waitForFunction(() => document.querySelector('#engine-status').textContent.includes('起動してください'));
    assert.equal(await page.locator('#voice').isDisabled(), true);
    await page.locator('#speech-engine').selectOption('browser');
    assert.equal(await page.locator('#voice').isDisabled(), false);
    assert.deepEqual(errors, []);
  } finally { await closeBrowser(browser); await new Promise(resolve => server.close(resolve)); }
});


test('standard home keeps operating controls reachable despite obsolete saved layout', { skip: !browserAvailable }, async t => {
  const browser = await chromium.launch({ headless: true, executablePath });
  const server = createServer({ dataDirectory: await temporaryDataDirectory(t), customizationDirectory: await scratch() }); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); await blockExternalFonts(page);
    await page.addInitScript(() => {
      localStorage.setItem('pokome-workspace-v1', JSON.stringify({ version: 1, talk: null, home: { panels: {
        comments: { x: 0, y: 0, w: 65, h: 100, z: 1 },
        now: { x: 67, y: 0, w: 33, h: 20, z: 1 },
        reading: { x: 67, y: 22, w: 33, h: 60, z: 1 },
        moderation: { x: 67, y: 84, w: 33, h: 14, z: 1 },
      } } }));
    });
    await page.goto('http://127.0.0.1:' + server.address().port); await appReady(page);
    assert.equal(await page.locator('.moderation').count(), 0);
    const total = await page.locator('#comment-list .comment').count();
    await page.locator('#comment-list .message').first().click();
    assert.equal(await page.locator('#user-actions').isVisible(), true);
    await page.locator('#hide-comment').click();
    assert.equal(await page.locator('#comment-list .comment').count(), total - 1);
    const author = page.locator('#comment-list .username').first();
    const username = await author.textContent();
    await author.focus(); await page.keyboard.press('Enter');
    assert.equal(await page.locator('#user-actions').isVisible(), true);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#user-actions').isVisible(), false);
    await author.click(); await page.locator('#mute-user').click();
    const { users: rules } = await waitForSettings(new URL(page.url()).origin, settings => Object.values(settings.users.twitch).some(rule => rule.muted));
    assert.equal(Object.values(rules.twitch).some(rule => rule.muted), true);
    assert.equal(Object.values(rules.kick).some(rule => rule.muted), false);
    await author.click(); await page.locator('#hide-user').click();
    assert.equal(await page.locator('#comment-list .username').filter({ hasText: username.slice(1) }).count(), 0);
    await openSettings(page, 'users');
    await page.locator('#user-list .user-row').filter({ hasText: username.slice(1) }).getByRole('button', { name: '非表示を解除', exact: true }).click();
    await page.locator('[data-page="home"]').click();
    const preview = await page.locator('.now').boundingBox();
    const controls = await page.locator('#home-connections').boundingBox();
    assert.ok(controls.x + controls.width <= preview.x);
    await page.locator('#stop-speech').scrollIntoViewIfNeeded();
    const button = await page.locator('#stop-speech').boundingBox(); const panel = await page.locator('#home-connections').boundingBox();
    assert.ok(button.y >= panel.y && button.y + button.height <= panel.y + panel.height);
    await page.locator('#stop-speech').click();
    await page.locator('[data-page="updates"]').click();
    assert.equal(await page.locator('#home-connections').isVisible(), false);
    assert.equal(await page.locator('#app-header #enter-talk').isVisible(), true);
    assert.equal(await page.locator('#page-title').textContent(), '更新情報');
    await page.locator('[data-page="home"]').click();
    assert.equal(await page.locator('#home-connections').isVisible(), true);
  } finally { await closeBrowser(browser); await new Promise(resolve => server.close(resolve)); }
});

test('first setup guide and full settings backup restore work through the UI', { skip: !browserAvailable }, async t => {
  const browser = await chromium.launch({ headless: true, executablePath });
  const server = createServer({ dataDirectory: await temporaryDataDirectory(t), customizationDirectory: await scratch() }); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const page = await browser.newPage(); await blockExternalFonts(page);
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto('http://127.0.0.1:' + server.address().port); await appReady(page);
    assert.equal(await page.locator('#setup-reminder').isVisible(), true);
    await page.locator('#start-setup').click(); await page.locator('#setup-connect').click();
    assert.equal(await page.locator('#home-page').isVisible(), true);
    await page.locator('#open-setup').click(); await page.locator('#setup-voice').click();
    assert.equal(await page.locator('#settings-speech').isVisible(), true);
    await page.locator('#open-setup').click(); await page.locator('#complete-setup').click();
    assert.equal(await page.locator('#setup-reminder').isVisible(), false);
    const base = 'http://127.0.0.1:' + server.address().port;
    await page.locator('[data-page="settings"]').click(); await page.locator('#studio-list-count').fill('42'); await page.locator('#studio-list-count').dispatchEvent('change');
    await page.locator('[data-page="studio"]').click();
    await openOutputSettings(page);
    await page.locator('#output-background').selectOption('key'); await page.locator('#output-key').selectOption('ff00ff');
    await waitForSettings(base, settings => settings.historyLimit === 42 && settings.setupComplete && settings.output.background === 'key' && settings.output.key === 'ff00ff');
    await openSettings(page, 'backup');
    const downloadPromise = page.waitForEvent('download'); await page.locator('#backup-settings').click();
    const download = await downloadPromise;
    const { readFile } = await import('node:fs/promises'); const backup = await readFile(await download.path());
    const exported = JSON.parse(backup.toString());
    assert.equal(exported.format, 'pokome-settings'); assert.equal(exported.version, 2);
    assert.equal(exported.settings.setupComplete, true);
    assert.deepEqual(exported.settings.output, { background: 'key', key: 'ff00ff' });
    // Backups hold operating settings only: no appearance, images or home layout.
    assert.doesNotMatch(backup.toString(), /pokome-studio|pokome-theme|pokome-overlays|pokome-workspace|data:image/);
    await page.locator('[data-page="settings"]').click(); await page.locator('#studio-list-count').fill('10'); await page.locator('#studio-list-count').dispatchEvent('change');
    await saveSetting(base, 'setupComplete', false);
    await saveSetting(base, 'output', { background: 'theme', key: '0000ff' });
    await page.waitForFunction(() => !document.querySelector('#setup-reminder').hidden && document.querySelector('#output-background').value === 'theme' && document.querySelector('#output-key').value === '0000ff');
    await applyInEditor(page, editor => editor.locator('#draft-theme').selectOption('rose'));
    await waitForDesign(base, design => design.studio.theme === 'rose');
    await openSettings(page, 'backup');
    await page.locator('#restore-settings').setInputFiles({ name: 'bad.json', mimeType: 'application/json', buffer: Buffer.from('{}') });
    // The file is read asynchronously, so wait for the status before checking the button.
    await page.locator('#backup-status').filter({ hasText: '読み込めませんでした' }).waitFor();
    assert.equal(await page.locator('#confirm-restore').isDisabled(), true);
    await page.locator('#restore-settings').setInputFiles({ name: 'settings.json', mimeType: 'application/json', buffer: backup });
    await page.locator('#backup-status').filter({ hasText: '見た目はcustomizationフォルダーのまま' }).waitFor();
    assert.equal(await page.locator('#confirm-restore').isDisabled(), false);
    await Promise.all([page.waitForEvent('load'), page.locator('#confirm-restore').click()]); await appReady(page);
    await page.locator('[data-page="settings"]').click();
    assert.equal(await page.locator('#studio-list-count').inputValue(), '42');
    assert.equal(await page.locator('#setup-reminder').evaluate(element => element.hidden), true);
    assert.equal(await page.locator('#output-background').inputValue(), 'key');
    assert.equal(await page.locator('#output-key').inputValue(), 'ff00ff');
    assert.equal((await readDesign(base)).studio.theme, 'rose', 'restoring settings leaves the folder design alone');
    // A browser-only backup restores operating settings and ignores its obsolete appearance.
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const legacy = { format: 'pokome-settings', version: 1, settings: {
      'pokome-connections': JSON.stringify({ twitch: 'legacy_channel', kick: 'legacy-kick' }),
      'pokome-auto-speech': JSON.stringify({ twitch: false, kick: true }),
      'pokome-voices': JSON.stringify({ twitch: '', kick: '' }),
      'pokome-speech-engines': JSON.stringify({ twitch: { engine: 'browser' }, kick: { engine: 'browser' } }),
      'pokome-speech-options': JSON.stringify({ twitch: { maxLength: 160 }, kick: { maxLength: 220 } }),
      'pokome-users-v2': JSON.stringify({ twitch: { '旧設定ユーザー': { hidden: true, muted: true } }, kick: {} }),
      'pokome-history-limit': '7',
    } };
    Object.assign(legacy.settings, {
      'pokome-studio': JSON.stringify({ theme: 'violet', title: '旧版のタイトル', image: png, source: 'image', listCount: 7 }),
      'pokome-theme-v1': '.pokome-workspace { invalid: ',
      'pokome-workspace-v1': 'malformed obsolete layout',
      'pokome-overlays-v1': JSON.stringify({ version: 1, items: [{ id: 'item-1', type: 'image', assetId: 'asset-1' }], assets: { 'asset-1': png } }),
    });
    await openSettings(page, 'backup');
    await page.locator('#restore-settings').setInputFiles({ name: 'old.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(legacy)) });
    await page.locator('#backup-status').filter({ hasText: '古い見た目・画像・配置は復元しません' }).waitFor();
    assert.equal(await page.locator('#confirm-restore').isDisabled(), false);
    await Promise.all([page.waitForEvent('load'), page.locator('#confirm-restore').click()]); await appReady(page);
    assert.equal((await readDesign(base)).studio.theme, 'rose');
    assert.equal((await readDesign(base)).theme, '');
    assert.equal((await readDesign(base)).studio.image, '');
    assert.equal((await readDesign(base)).ratios['16:9'], null);
    await page.locator('[data-page="settings"]').click();
    assert.equal(await page.locator('#studio-list-count').inputValue(), '7');
    assert.equal(await page.locator('#twitch-channel').inputValue(), 'legacy_channel');
    assert.equal(await page.locator('#max-length').inputValue(), '160');
    assert.equal(await page.locator('#setup-reminder').evaluate(element => element.hidden), false);
    assert.equal(await page.locator('#output-background').inputValue(), 'theme');
    assert.equal(await page.locator('#output-key').inputValue(), '00ff00');
    assert.deepEqual((await readSettings(base)).users.twitch['旧設定ユーザー'], { hidden: true, muted: true });
    assert.equal(await talkStage(page).locator('#actor-image').getAttribute('src'), null);
    assert.equal(await page.evaluate(() => ['pokome-studio', 'pokome-theme-v1', 'pokome-overlays-v1'].map(key => localStorage.getItem(key))).then(values => values.every(value => value === null)), true);
    assert.deepEqual(errors, []);
  } finally { await closeBrowser(browser); await new Promise(resolve => server.close(resolve)); }
});

// Regression: after a reload in talk mode, leaving talk mode went back to the
// stale talk history entry and immediately re-entered talk mode.
test('leaving talk mode after a reload in talk mode returns to the operating screen', { skip: !browserAvailable }, async t => {
  const browser = await chromium.launch({ headless: true, executablePath });
  const server = createServer({ dataDirectory: await temporaryDataDirectory(t), customizationDirectory: await scratch() }); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const page = await browser.newPage(); await blockExternalFonts(page);
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto('http://127.0.0.1:' + server.address().port); await appReady(page);
    await page.locator('#enter-talk').click();
    await page.reload(); await appReady(page);
    await page.locator('#enter-talk').click();
    await page.locator('#leave-talk').click();
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => document.body.classList.contains('talk-mode')), false);
    await page.locator('[data-page="studio"]').click();
    assert.equal(await page.locator('#studio-page').isVisible(), true);
    assert.deepEqual(errors, []);
  } finally { await closeBrowser(browser); await new Promise(resolve => server.close(resolve)); }
});


test('home ignores obsolete layout without clearing the saved value', { skip: !browserAvailable }, async t => {
  const browser = await chromium.launch({ headless: true, executablePath });
  const server = createServer({ dataDirectory: await temporaryDataDirectory(t), customizationDirectory: await scratch() });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const page = await browser.newPage(); await blockExternalFonts(page);
    await page.goto(`http://127.0.0.1:${server.address().port}`); await appReady(page);
    const legacy = JSON.stringify({ version: 1, home: { panels: { comments: { hidden: true, x: 50, y: 50, w: 5, h: 5 } } } });
    await page.evaluate(value => localStorage.setItem('pokome-workspace-v1', value), legacy);
    await page.reload(); await appReady(page);
    assert.equal(await page.locator('#workspace-editor,#layout-session,[data-layout-handle]').count(), 0);
    assert.equal(await page.locator('.workspace').evaluate(element => element.hasAttribute('data-fixed-layout')), false);
    assert.equal(await page.locator('.comments').isVisible(), true);
    assert.equal(await page.locator('.comments').evaluate(element => element.style.left), '');
    assert.equal(await page.evaluate(() => localStorage.getItem('pokome-workspace-v1')), legacy);

  } finally { await closeBrowser(browser); await new Promise(resolve => server.close(resolve)); }
});
