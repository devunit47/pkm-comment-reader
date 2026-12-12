import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultDesign, RATIOS, talkLayout, withTalk, talkActorImage } from '../src/shared/design-model.js';
import { normalizeStudio, THEME_ACCENTS } from '../src/shared/studio.js';
import { applyTemplate, TEMPLATES } from '../src/shared/stage-templates.js';

test('all new palettes survive normalization and resolve to valid theme accents', () => {
  for (const theme of ['ocean', 'apricot', 'wisteria', 'celadon', 'coral', 'mono']) {
    assert.equal(normalizeStudio({ theme }).theme, theme);
    assert.match(THEME_ACCENTS[theme], /^#[0-9a-f]{6}$/i);
  }
});

test('templates preserve personal art, overlays and other ratios and keep all panels editable', () => {
  const base = withTalk(defaultDesign(), '9:16', { actorImage: { mode: 'custom', scale: 140 } });
  base.studio.image = 'images/' + 'a'.repeat(64) + '.png';
  const original = structuredClone(base);
  assert.equal(Object.keys(TEMPLATES).length, 6);
  for (const ratio of RATIOS) {
    const layouts = new Set();
    for (const id of Object.keys(TEMPLATES)) {
      const next = applyTemplate(base, ratio, id, { image: ref => ref === base.studio.image });
      assert.equal(next.studio.image, original.studio.image);
      assert.deepEqual(talkActorImage(next, ratio), talkActorImage(base, ratio));
      for (const other of RATIOS.filter(r => r !== ratio)) assert.deepEqual(next.ratios[other], original.ratios[other]);
      const { panels } = talkLayout(next, ratio);
      const visible = Object.entries(panels).filter(([, panel]) => !panel.hidden);
      for (const [index, [name, a]] of visible.entries()) {
        for (const [other, b] of visible.slice(index + 1)) {
          assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y,
            [id, ratio, name, other].join('/'));
        }
      }
      layouts.add(JSON.stringify(panels));
      assert.equal(Object.keys(panels).length, 6);
      assert.ok(!panels.chat.hidden || !panels.speech.hidden || !panels.pinned.hidden);
      for (const p of Object.values(panels)) assert.ok(p.w >= 5 && p.h >= 5 && p.x >= 0 && p.y >= 0 && p.x + p.w <= 100 && p.y + p.h <= 100);
    }
    assert.equal(layouts.size, 6);
  }
  assert.deepEqual(base, original);
});
