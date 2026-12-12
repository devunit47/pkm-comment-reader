import { withTalk } from './design-model.js';
import { applyCommentPreset, normalizeStudio } from './studio.js';
import { normalizeLayout, PANEL_IDS } from './workspace-model.js';

// Each rectangle is [left, top, width, height] in canvas percentages.
// Unused panels remain editable at sensible positions when made visible.
export const TEMPLATES = Object.freeze({
  talk: {
    label: '雑談', description: '立ち絵と会話', preset: 'theme',
    wide: { header: [4, 5, 48, 17], actor: [4, 24, 48, 42], speech: [4, 68, 48, 27], chat: [55, 25, 41, 70], pinned: [55, 5, 41, 18] },
    tall: { header: [5, 6, 90, 9], actor: [5, 16, 90, 17], speech: [5, 45, 90, 13], chat: [5, 59, 90, 31], pinned: [5, 34, 90, 10] },
  },
  game: {
    label: 'ゲーム', description: '透過チップ', preset: 'chips', style: 'inline', count: 5,
    wide: { chat: [63, 32, 34, 63], pinned: [63, 10, 34, 20] },
    tall: { chat: [12, 56, 82, 34], pinned: [12, 44, 82, 11] },
  },
  work: {
    label: '作業', description: '左にコメント', preset: 'theme', style: 'compact',
    wide: { header: [40, 5, 56, 18], chat: [4, 5, 33, 90], speech: [40, 69, 56, 26], pinned: [40, 49, 56, 18] },
    tall: { header: [5, 6, 90, 10], chat: [5, 17, 62, 40], speech: [5, 74, 90, 16], pinned: [5, 59, 62, 12] },
  },
  question: {
    label: '質問', description: '固定を大きく', preset: 'theme', style: 'stacked', size: 32, count: 2,
    wide: { header: [7, 5, 86, 17], pinned: [7, 25, 86, 39], chat: [7, 68, 86, 27] },
    tall: { header: [6, 7, 88, 12], pinned: [6, 22, 88, 35], chat: [6, 60, 88, 30] },
  },
  radio: {
    label: 'ラジオ', description: '横長リスト', preset: 'theme', style: 'inline', count: 6,
    wide: { header: [5, 6, 88, 21], chat: [5, 44, 54, 50], speech: [61, 44, 34, 50], pinned: [5, 27, 90, 16] },
    tall: { header: [5, 7, 90, 12], chat: [5, 51, 90, 39], speech: [5, 21, 90, 16], pinned: [5, 39, 90, 10] },
  },
  lower: {
    label: '下帯', description: '固定だけ', preset: 'theme', size: 32,
    wide: { pinned: [5, 70, 90, 25] },
    tall: { pinned: [5, 71, 90, 19] },
  },
});

export function templateCells(id, ratio) {
  const template = TEMPLATES[id];
  return ratio === '9:16' ? template.tall : template.wide;
}

export function applyTemplate(design, ratio, id, imageOptions) {
  const template = TEMPLATES[id];
  const cells = templateCells(id, ratio), fallback = templateCells('talk', ratio);
  const panels = {};
  for (const [index, key] of PANEL_IDS.talk.entries()) {
    const [x, y, w, h] = cells[key] || fallback[key] || [5, 90, 90, 6];
    panels[key] = { x, y, w, h, z: key === 'pinned' ? 7 : index + 1, hidden: !cells[key] };
  }
  const look = applyCommentPreset(design.studio, template.preset, imageOptions);
  const studio = normalizeStudio({ ...look, commentStyle: template.style || look.commentStyle,
    fontSize: template.size || 20, maxVisible: template.count || 0, holdSeconds: 0,
    speechStyle: 'panel', decoration: false }, imageOptions);
  return withTalk({ ...design, studio }, ratio, { layout: normalizeLayout({ panels }, PANEL_IDS.talk) });
}
