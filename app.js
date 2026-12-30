import { generateFromText, diffSpecs, buildArchive, archiveBytes } from './src/generate.js';
import { markdownToHtml } from './src/markdown.js';

const $ = (id) => document.getElementById(id);

const state = { result: null, archive: {}, files: [], activeFile: null, tab: 'files' };
let runTimer = null;

function scheduleRun() {
  clearTimeout(runTimer);
  runTimer = setTimeout(run, 450);
}

async function loadExample() {
  try {
    const response = await fetch('./examples/petstore.yaml');
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    $('spec-input').value = await response.text();
    run();
  } catch (error) {
    showInputError(`Could not load the example spec (${error.message}). Paste a spec instead.`);
  }
}

function selectedTargets() {
  return Array.from(document.querySelectorAll('input[name="target"]:checked')).map((el) => el.value);
}

function run() {
  const specText = $('spec-input').value;
  const targets = selectedTargets();
  const packageName = $('package-input').value.trim() || undefined;

  if (!specText.trim()) {
    state.result = null;
    state.archive = {};
    state.files = [];
    state.activeFile = null;
    hideInputError();
    renderAll();
    return;
  }
  if (targets.length === 0) {
    showInputError('Select at least one target language.');
    return;
  }

  let result;
  try {
    result = generateFromText({ specText, targets, packageName });
  } catch (error) {
    showInputError(`Generation failed: ${error.message}`);
    return;
  }

  state.result = result;
  state.archive = buildArchive(result);
  state.files = Object.keys(state.archive).sort();
  if (!state.activeFile || !state.files.includes(state.activeFile)) {
    const preferred = state.files.find((f) => /\/src\/client\.(ts|py|go)$/.test(f) || /\/client\.go$/.test(f));
    state.activeFile = preferred ?? state.files[0] ?? null;
  }

  const errors = (result.diagnostics ?? []).filter((d) => d.severity === 'error');
  if (errors.length > 0) {
    showInputError(errors.map((e) => (e.where ? `[${e.where}] ` : '') + e.message).join('\n'));
  } else {
    hideInputError();
  }
  renderAll();
}

function showInputError(message) {
  const box = $('input-diagnostics');
  box.textContent = message;
  box.hidden = false;
}

function hideInputError() {
  const box = $('input-diagnostics');
  box.hidden = true;
  box.textContent = '';
}

function renderAll() {
  renderFiles();
  renderDocs();
  renderDiagnostics();
}

function renderFiles() {
  const tree = $('file-tree');
  tree.textContent = '';
  if (state.files.length === 0) {
    const note = document.createElement('p');
    note.className = 'empty-note';
    note.textContent = 'No files yet. Paste a spec and tap Generate.';
    tree.appendChild(note);
  } else {
    const groups = new Map();
    for (const path of state.files) {
      const idx = path.indexOf('/');
      const group = idx === -1 ? '' : path.slice(0, idx);
      const name = idx === -1 ? path : path.slice(idx + 1);
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push({ path, name });
    }
    for (const [group, items] of groups) {
      const wrap = document.createElement('div');
      wrap.className = 'file-group';
      const title = document.createElement('div');
      title.className = 'file-group-title';
      title.textContent = group || 'root';
      wrap.appendChild(title);
      for (const item of items) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'file-item' + (item.path === state.activeFile ? ' active' : '');
        btn.textContent = item.name;
        btn.dataset.path = item.path;
        wrap.appendChild(btn);
      }
      tree.appendChild(wrap);
    }
  }
  renderCode();
}

function renderCode() {
  const pathEl = $('file-path');
  const codeEl = $('code-text');
  const copyBtn = $('copy-btn');
  const downloadBtn = $('download-btn');
  if (!state.activeFile || state.archive[state.activeFile] === undefined) {
    pathEl.textContent = '—';
    codeEl.textContent = '';
    copyBtn.disabled = true;
    downloadBtn.disabled = state.files.length === 0;
    return;
  }
  pathEl.textContent = state.activeFile;
  codeEl.textContent = state.archive[state.activeFile];
  copyBtn.disabled = false;
  downloadBtn.disabled = false;
  $('code-output').scrollTop = 0;
  $('code-output').scrollLeft = 0;
}

function renderDocs() {
  const docsEl = $('docs-output');
  const markdown = state.archive['docs/api-reference.md'];
  if (!markdown) {
    docsEl.innerHTML = '';
    const note = document.createElement('p');
    note.className = 'empty-note';
    note.textContent = 'No documentation yet. Generate from a valid spec first.';
    docsEl.appendChild(note);
    return;
  }
  docsEl.innerHTML = markdownToHtml(markdown);
}

function renderDiagnostics() {
  const list = $('diag-list');
  const badge = $('diag-count');
  list.textContent = '';
  const diagnostics = state.result?.diagnostics ?? [];
  if (diagnostics.length === 0) {
    const li = document.createElement('li');
    li.className = 'empty-note';
    li.textContent = state.result ? 'No diagnostics — the spec is clean.' : 'Nothing to report yet.';
    list.appendChild(li);
  } else {
    for (const d of diagnostics) {
      const li = document.createElement('li');
      li.className = `diag-item ${d.severity}`;
      if (d.where) {
        const where = document.createElement('span');
        where.className = 'where';
        where.textContent = d.where;
        li.appendChild(where);
      }
      const message = document.createElement('span');
      message.className = 'message';
      message.textContent = d.message;
      li.appendChild(message);
      list.appendChild(li);
    }
  }
  const hasErrors = diagnostics.some((d) => d.severity === 'error');
  if (diagnostics.length > 0) {
    badge.hidden = false;
    badge.textContent = String(diagnostics.length);
    badge.className = 'badge' + (hasErrors ? ' error' : '');
  } else {
    badge.hidden = true;
  }
}

function switchTab(tab) {
  state.tab = tab;
  for (const btn of document.querySelectorAll('.tab')) {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  }
  for (const pane of document.querySelectorAll('.tab-pane')) {
    pane.classList.toggle('active', pane.id === `tab-${tab}`);
  }
}

async function copyActiveFile() {
  if (!state.activeFile) return;
  const text = state.archive[state.activeFile] ?? '';
  const btn = $('copy-btn');
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    btn.textContent = 'Copied';
  } catch {
    btn.textContent = 'Copy failed';
  }
  setTimeout(() => {
    btn.textContent = 'Copy';
  }, 1400);
}

function downloadZip() {
  if (!state.result || state.files.length === 0) return;
  const bytes = archiveBytes(state.result);
  const blob = new Blob([bytes], { type: 'application/zip' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'apigen-output.zip';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function runDiff() {
  const container = $('diff-result');
  container.textContent = '';
  const oldText = $('diff-old').value;
  const newText = $('spec-input').value;
  if (!oldText.trim() || !newText.trim()) {
    const note = document.createElement('p');
    note.className = 'empty-note';
    note.textContent = 'Provide both a previous spec and a current spec.';
    container.appendChild(note);
    return;
  }
  let result;
  try {
    result = diffSpecs({ oldText, newText });
  } catch (error) {
    const note = document.createElement('p');
    note.className = 'empty-note';
    note.textContent = `Diff failed: ${error.message}`;
    container.appendChild(note);
    return;
  }
  if (result.diagnostics && result.diagnostics.length > 0) {
    for (const d of result.diagnostics) {
      const div = document.createElement('div');
      div.className = 'change breaking';
      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.textContent = 'ERROR';
      const msg = document.createElement('span');
      msg.textContent = (d.where ? `[${d.where}] ` : '') + d.message;
      div.appendChild(tag);
      div.appendChild(msg);
      container.appendChild(div);
    }
    return;
  }
  const summary = document.createElement('div');
  summary.className = 'diff-summary';
  summary.textContent =
    result.changes.length === 0
      ? 'No differences.'
      : `${result.breaking} breaking change${result.breaking === 1 ? '' : 's'}, ${result.features} new feature${result.features === 1 ? '' : 's'}.`;
  container.appendChild(summary);

  const order = { breaking: 0, feature: 1, info: 2 };
  const sorted = result.changes.slice().sort((a, b) => (order[a.severity] ?? 9) - (order[b.severity] ?? 9));
  for (const change of sorted) {
    const div = document.createElement('div');
    div.className = `change ${change.severity}`;
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = change.severity === 'breaking' ? 'BREAKING' : change.severity === 'feature' ? 'FEATURE' : 'INFO';
    const msg = document.createElement('span');
    msg.textContent = change.message;
    div.appendChild(tag);
    div.appendChild(msg);
    container.appendChild(div);
  }
}

function init() {
  $('example-btn').addEventListener('click', loadExample);
  $('generate-btn').addEventListener('click', run);
  $('copy-btn').addEventListener('click', copyActiveFile);
  $('download-btn').addEventListener('click', downloadZip);
  $('diff-btn').addEventListener('click', runDiff);
  $('spec-input').addEventListener('input', scheduleRun);
  $('package-input').addEventListener('input', scheduleRun);
  for (const box of document.querySelectorAll('input[name="target"]')) {
    box.addEventListener('change', run);
  }
  $('file-input').addEventListener('change', async (event) => {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    try {
      $('spec-input').value = await file.text();
      run();
    } catch (error) {
      showInputError(`Could not read ${file.name}: ${error.message}`);
    }
    event.target.value = '';
  });
  $('file-tree').addEventListener('click', (event) => {
    const btn = event.target.closest('.file-item');
    if (!btn) return;
    state.activeFile = btn.dataset.path;
    for (const item of document.querySelectorAll('.file-item')) {
      item.classList.toggle('active', item === btn);
    }
    renderCode();
  });
  for (const tab of document.querySelectorAll('.tab')) {
    tab.addEventListener('click', () => switchTab(tab.dataset.tab));
  }
  loadExample();
}

init();
