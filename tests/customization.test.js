import test from 'node:test';
import assert from 'node:assert/strict';
import { editionInfo } from '../src/browser/customization.js';

test('all launch methods use the same local features', () => {
  const local = editionInfo();
  assert.match(local.services, /YouTube/);
  assert.match(local.services, /Twitch/);
  assert.match(local.services, /Kick/);
  assert.match(local.speech, /別途インストール・起動が必要/);
  assert.match(local.files, /一覧から選べます/);
});
