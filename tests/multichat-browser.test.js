import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { STAGE_THEMES } from '../src/shared/studio.js';
import { createServer } from '../server.js';
import { chromium, executablePath, browserAvailable, closeBrowser, appReady, blockExternalFonts, applyInEditor,
  temporaryDataDirectory, talkStage, matrixCases, closeEditor, waitForSettings, readDesign } from './browser-support.js';

async function open(t, { google } = {}) {
  const dataDirectory = await temporaryDataDirectory();
  if (google) await writeFile(join(dataDirectory, 'google-client.json'), JSON.stringify({
    installed: { client_id: 'demo.apps.googleusercontent.com' },
  }));
  const server = createServer({ dataDirectory, customizationDirectory: await temporaryDataDirectory(), authPlatform: 'linux', fetchImpl: google });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(async () => { await closeBrowser(browser); await new Promise(resolve => server.close(resolve)); });
  const context = await browser.newContext({ viewport: { width: 1440, height: 950 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(5000);
  await blockExternalFonts(page);
  await page.addInitScript(() => {
    window.spoken = [];
    speechSynthesis.speak = utterance => window.spoken.push(utterance.text);
    window.WebSocket = class {
      constructor(url) {
        this.kick = url.startsWith('ws://127.0.0.1:');
        window[this.kick ? 'ki' : 'tw'] = this;
        queueMicrotask(() => this.receive(this.kick ? { request: 'Hello', info: { name: 'Streamer.bot' } } : ':server 366 nick #test :End'));
      }
      receive(data) { this.onmessage({ data: typeof data === 'string' ? data : JSON.stringify(data) }); }
      send(body) {
        if (!this.kick) return;
        const { id } = JSON.parse(body);
        queueMicrotask(() => this.receive({ status: 'ok', id, platforms: { kick: { broadcasterLogin: 'mykick' } }, connected: ['kick'] }));
      }
      close() {}
    };
  });
  if (!google) {
    await page.route('**/api/auth/youtube', route => route.fulfill({ json: { status: 'signed-in', displayName: 'test' } }));
    await page.route('**/api/youtube/broadcasts', route => route.fulfill({ json: { items: [{ title: '夜の雑談', id: 'aB_cdEF0123' }] } }));
    await page.route('**/api/youtube/chat', route => route.fulfill({ json: {
      chatId: 'room', pageToken: 'next', interval: 30000, removed: [], messages: [{ id: 'y1', user: 'viewer', text: '<img> YT only' }],
    } }));
  }
  await page.goto(base); await appReady(page);
  return { page, base, errors };
}

test('merge requires three confirmations, retains attribution and cannot switch or leak into the output', { skip: !browserAvailable }, async t => {
  const { page, base, errors } = await open(t);
  const list = page.locator('#comment-list');
  const output = await page.context().newPage();
  await blockExternalFonts(output); await output.goto(base + '/output.html');
  // The operator keeps the controller foregrounded while OBS receives the feed.
  await page.bringToFront();
  await page.locator('#merge-toggle').click();
  const agree = page.locator('#merge-dialog input[type=checkbox]');
  assert.equal(await agree.count(), 3);
  await agree.nth(0).check(); await agree.nth(1).check();
  assert.equal(await page.locator('#merge-confirm').isDisabled(), true);
  await page.keyboard.press('Escape');
  await page.locator('#twitch-channel').fill('test'); await page.locator('#twitch-connection-toggle').click();
  await page.locator('#kick-connection-toggle').click();
  await page.locator('#kick-tab-status').filter({ hasText: '接続済み' }).waitFor();
  await page.locator('#youtube-load').click();
  await page.locator('#youtube-broadcasts').selectOption('aB_cdEF0123');
  assert.equal(await page.locator('#youtube-channel').inputValue(), 'aB_cdEF0123');
  await page.locator('#youtube-connection-toggle').click();
  await page.locator('#youtube-tab-status').filter({ hasText: '接続済み' }).waitFor();
  await page.evaluate(() => {
    window.ki.receive({ event: { source: 'Kick', type: 'ChatMessage' }, data: { messageId: 'k1', user: { name: 'viewer' }, text: 'KI only' } });
    window.tw.receive(':viewer!viewer@host PRIVMSG #test :TW only');
  });
  assert.deepEqual(await list.locator('.message').allTextContents(), ['TW only']);
  const controls = await page.locator('#stop-speech').boundingBox();
  assert.ok(controls.y + controls.height <= 800, 'connected cards leave the stop button in reach');
  // Saving a connection may replace the rows. Read the attached node in the same turn.
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('#comment-list .message')).fontSize), '18px');
  await page.locator('#merge-toggle').click();
  assert.equal(await agree.first().isChecked(), false);
  for (const checkbox of await agree.all()) await checkbox.check();
  await page.locator('#merge-confirm').click();
  assert.deepEqual(await list.locator('.message').allTextContents(), ['<img> YT only', 'KI only', 'TW only']);
  assert.deepEqual(await list.locator('.comment').evaluateAll(rows => rows.map(row => row.dataset.source)), ['youtube', 'kick', 'twitch']);
  assert.equal(await list.locator('.message img').count(), 0);
  assert.ok(await page.locator('[data-platform=kick]').isDisabled(), 'a service label cannot change the output while merged');
  await page.locator('[data-page=settings]').click();
  await page.locator('[data-settings-section=users]').click();
  await page.locator('#settings-platform').selectOption('youtube');
  assert.equal(await page.locator('#users-platform').textContent(), 'YouTube');
  assert.equal(await page.locator('#output-platform').inputValue(), 'twitch');
  await page.locator('[data-page=home]').click();
  await list.locator('.message').first().click();
  assert.equal(await page.locator('#pin-comment').isEnabled(), false);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#output-platform').inputValue(), 'twitch');
  await output.locator('#stage-chat-list').filter({ hasText: 'TW only' }).waitFor();
  for (const stage of [output, talkStage(page)]) assert.doesNotMatch(await stage.locator('#stage-chat-list').innerText(), /YT only|KI only/);
  const spoken = await page.evaluate(() => window.spoken);
  assert.match(JSON.stringify(spoken), /TW only/);
  assert.doesNotMatch(JSON.stringify(spoken), /YT only|KI only/);
  await list.locator('.message').last().click();
  await page.locator('#pin-comment').click();
  await output.locator('#stage-pinned-list').filter({ hasText: 'TW only' }).waitFor();
  const selector = page.locator('#output-platform');
  for (const [source, text] of [['kick', 'KI only'], ['youtube', '<img> YT only'], ['twitch', 'TW only']]) {
    await selector.selectOption(source);
    await output.locator('#stage-chat-list').filter({ hasText: text }).waitFor();
    for (const stage of [output, talkStage(page)]) {
      const messages = await stage.locator('#stage-chat-list').textContent();
      for (const value of ['KI only', '<img> YT only', 'TW only']) assert.equal(messages.includes(value), value === text);
      assert.equal((await stage.locator('#stage-pinned-list').textContent()).includes('TW only'), source === 'twitch');
    }
    assert.equal(await list.locator('.message').count(), 3);
  }
  await page.locator('#search').fill('KI');
  assert.deepEqual(await list.locator('.message').allTextContents(), ['KI only']);
  await page.locator('#merge-toggle').click();
  assert.equal(await page.locator('#search').inputValue(), '');
  await page.locator('[data-platform=youtube]').click();
  assert.deepEqual(await list.locator('.message').allTextContents(), ['<img> YT only']);
  await waitForSettings(base, s => s.connections.youtube === 'aB_cdEF0123');
  await page.reload(); await appReady(page);
  assert.equal(await page.locator('#merge-toggle').getAttribute('aria-pressed'), 'false');
  assert.deepEqual(errors, []);
});

test('reader preferences persist separately and a built-in template changes only the editor draft until apply', { skip: !browserAvailable }, async t => {
  const { page, base, errors } = await open(t);
  await page.locator('#reader-options').click();
  await page.locator('#reader-platform').selectOption('kick');
  await page.locator('#reader-time').uncheck();
  await page.locator('#reader-save').click();
  await waitForSettings(base, s => s.reader?.kick?.time === false && s.reader.twitch.time);
  await page.locator('[data-platform=kick]').click();
  assert.equal(await page.locator('#comment-list .time').first().isVisible(), false);
  await applyInEditor(page, async editor => {
    assert.equal(await editor.locator('[data-template]').count(), 6);
    await editor.locator('[data-template=game]').click();
    await editor.locator('#draft-theme').selectOption('ocean');
    assert.equal((await readDesign(base)).studio.theme, 'mint');
  });
  const result = await readDesign(base);
  assert.equal(result.studio.theme, 'ocean');
  assert.ok(result.ratios['16:9'].layout.panels.actor.hidden);
  assert.deepEqual(errors, []);
});

test('template samples update the actual preview for each ratio and color scheme and can be discarded', { skip: !browserAvailable }, async t => {
  const { page, base, errors } = await open(t);
  const before = await readDesign(base);
  const editor = page.locator('#design-preview-editor');
  await page.locator('[data-page="studio"]').click();
  await editor.locator('#open-design-preview').click();
  await editor.locator('#apply-design:not(:disabled)').waitFor();
  const preview = editor.frameLocator('#design-preview-frame');
  const axes = { theme: ['ocean', 'apricot', 'wisteria', 'celadon', 'coral', 'mono'],
    layout: ['talk', 'game', 'work', 'question', 'radio', 'lower'], ratio: ['16:9', '9:16', '4:3'], scheme: ['dark', 'light'] };
  for (const { theme, layout, ratio, scheme } of matrixCases(axes)) {
    await page.emulateMedia({ colorScheme: scheme });
    await editor.locator('#preview-ratio').selectOption(ratio);
    const sketches = await editor.locator('.template-map').evaluateAll(elements => elements.map(element => {
      const box = element.getBoundingClientRect();
      return [box.width / box.height, element.children.length];
    }));
    assert.equal(sketches.length, 6);
    const [width, height] = ratio.split(':').map(Number);
    for (const [aspect, count] of sketches) assert.ok(count >= 1 && Math.abs(aspect - width / height) < .01);
    await editor.locator('[data-template=' + layout + ']').click();
    await editor.locator('[data-swatch=' + theme + ']').click();
    const stage = preview.locator('#talk-stage[data-theme=' + theme + ']');
    const result = await stage.evaluate(el => {
      const style = getComputedStyle(el);
      return [style.getPropertyValue('--stage-bg').trim(), style.getPropertyValue('--stage-accent').trim(),
        el.querySelector('.stage-chat').checkVisibility(), el.querySelector('.stage-pinned').checkVisibility()];
    });
    const palette = STAGE_THEMES[theme];
    const label = [theme, layout, ratio, scheme].join('/');
    assert.deepEqual(result, [palette.background, palette.accent, layout !== 'lower', true], label);
    const color = layout === 'game' ? '#3b6e58' : palette.accent;
    const rgb = 'rgb(' + color.slice(1).match(/../g).map(hex => parseInt(hex, 16)).join(', ') + ')';
    for (const id of layout === 'lower' ? ['pinned'] : ['chat', 'pinned']) {
      const author = stage.locator('#stage-' + id + '-list .pokome-comment__author').first();
      assert.equal(await author.evaluate(el => getComputedStyle(el).color), rgb, label + '/' + id);
    }
  }
  await closeEditor(editor);
  assert.deepEqual(await readDesign(base), before);
  assert.deepEqual(errors, []);
});

test('Google browser authorization, selection and logout reach the local server without exposing past chat to speech', { skip: !browserAvailable }, async t => {
  const { page, errors } = await open(t, { google: async url => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/token') return Response.json({ access_token: 'offline-test', expires_in: 3600 });
    if (pathname === '/revoke') return new Response('');
    if (pathname.endsWith('/channels')) return Response.json({ items: [{ id: 'owner', snippet: { title: 'テスト配信者' } }] });
    if (pathname.endsWith('/liveBroadcasts')) return Response.json({ items: searchParams.get('broadcastStatus') === 'active'
      ? [{ id: 'aXCdEFghij1', snippet: { channelId: 'owner', title: '自分の配信' } }] : [] });
    if (pathname.endsWith('/videos')) return Response.json({ items: [{ liveStreamingDetails: { activeLiveChatId: 'abc' } }] });
    if (pathname.endsWith('/liveChat/messages')) return Response.json({ items: [
      { id: 'old', authorDetails: { displayName: '視聴者' }, snippet: { type: 'textMessageEvent', displayMessage: '過去ログです' } },
    ], nextPageToken: 'next', pollingIntervalMillis: 120000 });
    throw new Error('unexpected endpoint');
  } });
  await page.context().route('https://accounts.google.com/**', async route => {
    const params = new URL(route.request().url()).searchParams;
    const redirect = params.get('redirect_uri') + '?code=test&state=' + params.get('state');
    await route.fulfill({ contentType: 'text/html', body: '<a href="' + redirect + '">Allow</a>' });
  });
  const popup = page.context().waitForEvent('page');
  await page.locator('#youtube-login').click();
  const consent = await popup;
  consent.setDefaultTimeout(5000);
  await consent.getByText('Allow').click();
  await consent.getByText('YouTubeにログインしました', { exact: false }).waitFor();
  await consent.close();
  await page.locator('#youtube-account').filter({ hasText: 'テスト配信者' }).waitFor();
  await page.locator('[data-platform=youtube]').click();
  await page.locator('#youtube-load').click();
  await page.locator('#youtube-broadcasts').selectOption('aXCdEFghij1');
  await page.locator('#youtube-connection-toggle').click();
  await page.locator('#comment-list .message').filter({ hasText: '過去ログです' }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.spoken), []);
  await page.locator('[data-page=settings]').click();
  await page.locator('#youtube-account-action').click();
  await page.locator('#youtube-account-action').filter({ hasText: 'Googleでログイン' }).waitFor();
  await page.locator('[data-page=home]').click();
  assert.equal(await page.locator('#comment-list .message').count(), 0);
  assert.equal(await page.locator('#youtube-broadcasts option').count(), 0);
  assert.equal(await page.locator('#youtube-login').isVisible(), true);
  assert.deepEqual(errors, []);
});

test('a narrow dock keeps comment, connection and output shortcuts and the review dialogs within reach', { skip: !browserAvailable }, async t => {
  const { page, errors } = await open(t);
  for (const { width, scheme } of matrixCases({ width: [150, 300], scheme: ['light', 'dark'] })) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width, height: 740 });
    for (const destination of ['home-connections', 'output-choice', 'home-speech', 'home-comments']) {
      await page.locator('[data-jump=' + destination + ']').click();
      const box = await page.locator('#' + destination).boundingBox();
      assert.ok(box.y >= 0 && box.y < 740);
    }
    for (const [trigger, dialog] of [['#merge-toggle', '#merge-dialog'], ['#reader-options', '#reader-dialog']]) {
      await page.locator(trigger).click();
      assert.equal(await page.locator(dialog).evaluate(element => element.scrollWidth <= element.clientWidth + 1), true);
      await page.keyboard.press('Escape');
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  assert.deepEqual(errors, []);
});

test('a connection from a different service cannot replace a selected YouTube broadcast', { skip: !browserAvailable }, async t => {
  const { page, base } = await open(t);
  await page.locator('#youtube-load').click();
  await page.locator('#youtube-broadcasts').selectOption('aB_cdEF0123');
  await page.locator('#youtube-broadcasts').selectOption('');
  assert.equal(await page.locator('#youtube-channel').inputValue(), '');
  await page.locator('#youtube-broadcasts').selectOption('aB_cdEF0123');
  await page.locator('#kick-connection-toggle').click();
  await waitForSettings(base, value => value.connections.kick === 'mykick');
  assert.equal(await page.locator('#youtube-channel').inputValue(), 'aB_cdEF0123');
  assert.equal(await page.locator('#youtube-broadcasts').inputValue(), 'aB_cdEF0123');
});

test('a missed logout notification cannot leave an earlier Google account active after reconnect', { skip: !browserAvailable }, async t => {
  const { page, errors } = await open(t);
  let sessionId = 'first';
  await page.route('**/api/auth/youtube', route => route.fulfill({ json: { status: 'signed-in', sessionId, displayName: '同じ名前' } }));
  await page.addInitScript(() => {
    window.EventSource = class extends EventSource {
      constructor(url, options) {
        super(url, options);
        if (String(url).includes('/settings/')) window.reopenSettings = () => this.dispatchEvent(new Event('open'));
      }
    };
  });
  await page.reload(); await appReady(page);
  await page.locator('#youtube-account').filter({ hasText: '同じ名前' }).waitFor();
  await page.locator('#output-platform').selectOption('youtube');
  await page.locator('#youtube-load').click();
  await page.locator('#youtube-broadcasts').selectOption('aB_cdEF0123');
  await page.locator('#youtube-connection-toggle').click();
  await page.locator('#comment-list .message').filter({ hasText: 'YT only' }).click();
  await page.locator('#pin-comment').click();
  assert.ok(await page.locator('#pinned-content').isVisible());
  sessionId = 'next';
  const reload = page.waitForResponse('**/api/auth/youtube');
  await page.evaluate(() => window.reopenSettings());
  await (await reload).finished();
  await page.locator('#youtube-tab-status').filter({ hasText: '未接続' }).waitFor();
  assert.equal(await page.locator('#pinned-content').isVisible(), false);
  assert.equal(await page.locator('#comment-list .message').count(), 0);
  assert.equal(await page.locator('#youtube-broadcasts option').count(), 0);
  assert.equal(await page.locator('#youtube-choose').isVisible(), true);
  assert.deepEqual(errors, []);
});
