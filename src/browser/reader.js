import { normalizeReader } from '../shared/settings-model.js';
import { visibleMessages } from './chat-state.js';

// This projection is for the control page only. The stage never reads it.
export function readerRows(states, active, merged, filters) {
  if (!merged) return visibleMessages(states[active]).map(message => ({ platform: active, message }));
  const entries = Object.entries(states);
  const demo = entries.every(([, state]) => state.status === 'デモモード');
  return entries.flatMap(([platform, state]) =>
    !demo && state.status === 'デモモード' ? [] : visibleMessages({ ...state, ...filters }).map(message => ({ platform, message }))
  ).sort((a, b) => a.message.id - b.message.id);
}

export function initializeReader({ settingsStore, active, save, onMerge }) {
  const $ = id => document.getElementById(id);
  for (const link of $('dock-links').children) {
    link.onclick = () => {
      const section = $(link.dataset.jump);
      section.querySelector('button,select,input')?.focus({ preventScroll: true });
      section.scrollIntoView({ block: 'start' });
    };
  }
  const confirm = $('merge-dialog');
  const checks = [...confirm.querySelectorAll('input')];
  $('merge-toggle').onclick = () => {
    if ($('merge-toggle').getAttribute('aria-pressed') === 'true') { onMerge(false); return; }
    confirm.returnValue = '';
    confirm.querySelector('form').reset();
    $('merge-confirm').disabled = true;
    confirm.showModal();
  };
  confirm.onchange = () => { $('merge-confirm').disabled = !checks.every(check => check.checked); };
  confirm.querySelector('form').onsubmit = event => {
    if (event.submitter?.value === 'merge' && checks.every(check => check.checked)) onMerge(true);
  };
  const dialog = $('reader-dialog');
  const service = $('reader-platform');
  const colors = { twitch: '#9146ff', youtube: '#ff0033', kick: '#53fc18' };
  let draft;
  function show() {
    const pref = draft[service.value];
    $('reader-color').value = pref.color || colors[service.value];
    $('reader-time').checked = pref.time;
    $('reader-size').value = pref.size;
    $('reader-gap').value = pref.gap;
  }
  $('reader-options').onclick = () => {
    draft = normalizeReader(settingsStore.settings.reader);
    service.value = active();
    show();
    dialog.returnValue = '';
    dialog.showModal();
  };
  service.onchange = show;
  for (const key of ['color', 'time', 'size', 'gap']) {
    const field = $('reader-' + key);
    field.oninput = () => {
      draft[service.value][key] = key === 'time' ? field.checked : key === 'color' ? field.value : Number(field.value);
    };
  }
  $('reader-reset').onclick = () => { draft[service.value] = normalizeReader()[service.value]; show(); };
  dialog.querySelector('form').onsubmit = event => { if (event.submitter?.value === 'save') save('reader', draft); };
}
