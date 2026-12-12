import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSettings, settingsDocument, SETTINGS_FIELDS } from '../src/shared/settings-model.js';

test('settings retain existing defaults and isolate operating fields from appearance', () => {
  const settings = normalizeSettings({ studio: { title: 'private' }, output: { size: '1080x1920' } });
  assert.deepEqual(Object.keys(settings), SETTINGS_FIELDS);
  assert.equal(settings.historyLimit, 300);
  assert.deepEqual(settings.autoSpeech, { twitch: true, kick: true, youtube: true });
  assert.deepEqual(settings.output, { background: 'theme', key: '00ff00' });
  assert.equal(settings.setupComplete, false);
  assert.deepEqual(normalizeSettings(null), settings);
});

test('settings normalize untrusted values and preserve valid service-specific rules', () => {
  const input = JSON.parse('{"users":{"twitch":{"__proto__":{"hidden":true},"viewer":{"hidden":true,"muted":"true"},"empty":{},"both":{"hidden":true,"muted":true}},"kick":[]}}');
  Object.assign(input, {
    connections: { twitch: 'EXAMPLE', kick: '../invalid' }, voices: { twitch: 'voice-uri', kick: 'x'.repeat(501) },
    autoSpeech: { twitch: false, kick: 'false' }, historyLimit: 42, setupComplete: true,
    speechEngines: { twitch: { engine: 'voicevox', voicevox: '7', coeiroink: 'invalid' } },
    speechOptions: { twitch: { maxLength: 200, skipNightbot: false, userInterval: 5, unknown: 1 }, kick: { maxLength: 999 } },
    output: { background: 'key', key: 'ff00ff', size: '1080x1920' },
  });
  const settings = normalizeSettings(input);
  assert.deepEqual(settings.connections, { twitch: 'example', kick: '', youtube: '' });
  assert.deepEqual(settings.voices, { twitch: 'voice-uri', kick: '', youtube: '' });
  assert.deepEqual(settings.autoSpeech, { twitch: false, kick: true, youtube: true });
  assert.equal(settings.speechEngines.twitch.voicevox, '7');
  assert.equal(settings.speechEngines.twitch.coeiroink, '');
  assert.equal(settings.speechOptions.twitch.maxLength, 200);
  assert.equal(settings.speechOptions.kick.maxLength, 100);
  assert.equal(settings.speechOptions.twitch.skipNightbot, false);
  assert.equal(Object.hasOwn(settings.speechOptions.twitch, 'unknown'), false);
  assert.deepEqual(settings.users.twitch.viewer, { hidden: true, muted: false });
  assert.deepEqual(settings.users.twitch.empty, { hidden: false, muted: false });
  assert.equal(Object.hasOwn(settings.users.twitch, '__proto__'), true);
  assert.deepEqual(settings.users.kick, {});
  assert.equal({}.hidden, undefined);
  assert.deepEqual(settings.output, { background: 'key', key: 'ff00ff' });
  assert.equal(settingsDocument(settings).version, 2);
  assert.equal(settingsDocument(settings).format, 'pokome-settings');
  assert.deepEqual(normalizeSettings(settings), settings);
  settings.users.twitch.viewer.hidden = false;
  assert.equal(input.users.twitch.viewer.hidden, true, 'normalization must detach saved input');
});

test('malformed collections do not expose inherited preferences', () => {
  const result = normalizeSettings({ users: { twitch: Object.create({ inherited: { hidden: true } }) },
    autoSpeech: [], speechOptions: null, historyLimit: '10', setupComplete: 'true' });
  assert.deepEqual(result.users, { twitch: {}, kick: {}, youtube: {} });
  assert.equal(result.historyLimit, 300);
  assert.equal(result.setupComplete, false);
});

test('released user rules keep the user available after reopening the app', () => {
  const settings = normalizeSettings({ users: { twitch: { viewer: { hidden: false, muted: false } } } });
  assert.deepEqual(settings.users.twitch.viewer, { hidden: false, muted: false });
});

test('reader preferences are bounded, independent of the stream design and exclude consent and credentials', () => {
  const youtube = { size: 32, color: '#ef6666', time: false, gap: 4 };
  const settings = normalizeSettings({
    reader: { youtube, kick: { size: 5000, gap: 9000, time: 'false', color: 'url(https://invalid/)' } },
    merged: true, password: 'never-save', readerConfirmation: true, tokens: {},
  });
  assert.deepEqual(settings.reader.youtube, youtube);
  assert.deepEqual(settings.reader.kick, { size: 18, color: '', time: true, gap: 12 });
  assert.deepEqual(settings.reader.twitch, settings.reader.kick);
  assert.doesNotMatch(JSON.stringify(settingsDocument(settings)), /never-save|Confirmation|merged|tokens/);
});
