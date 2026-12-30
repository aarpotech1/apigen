// Orchestration: spec text -> IR -> per-target files, docs and diffs.

import { loadSpec, buildIr, SpecError, GENERATOR } from './ir.js';
import { typescript } from './targets/typescript.js';
import { python } from './targets/python.js';
import { go } from './targets/go.js';
import { diffIr } from './diff.js';
import { renderDocs } from './docs.js';
import { createZip } from './zip.js';

export { GENERATOR, SpecError };

export const TARGETS = { typescript, python, go };

const ALIASES = {
  ts: 'typescript',
  typescript: 'typescript',
  py: 'python',
  python: 'python',
  go: 'go',
  golang: 'go',
};

export function normalizeTargets(list) {
  const ids = [];
  const unknown = [];
  for (const raw of list) {
    const id = ALIASES[String(raw).trim().toLowerCase()];
    if (!id) unknown.push(String(raw));
    else if (!ids.includes(id)) ids.push(id);
  }
  return { ids, unknown };
}

export function generateFromText({ specText, targets = ['typescript'], packageName }) {
  let doc;
  try {
    doc = loadSpec(specText);
  } catch (error) {
    if (error instanceof SpecError) {
      return { ir: null, diagnostics: [{ severity: 'error', message: error.message, where: 'spec' }], targets: {} };
    }
    throw error;
  }
  const { ir, diagnostics } = buildIr(doc, { specText });
  if (!ir) return { ir: null, diagnostics, targets: {} };

  const normalized = normalizeTargets(targets);
  for (const name of normalized.unknown) {
    diagnostics.push({ severity: 'warning', message: `Unknown target "${name}" was skipped.`, where: 'targets' });
  }
  const output = {};
  for (const id of normalized.ids) {
    const target = TARGETS[id];
    try {
      output[id] = { files: target.render(ir, { packageName }) };
    } catch (error) {
      diagnostics.push({ severity: 'error', message: `Target "${id}" failed: ${error.message}`, where: id });
    }
  }
  return { ir, diagnostics, targets: output };
}

export function diffSpecs({ oldText, newText }) {
  const parseBoth = () => {
    const errors = [];
    let oldDoc;
    let newDoc;
    try {
      oldDoc = loadSpec(oldText);
    } catch (error) {
      if (error instanceof SpecError) errors.push({ severity: 'error', message: `Old spec: ${error.message}`, where: 'old' });
      else throw error;
    }
    try {
      newDoc = loadSpec(newText);
    } catch (error) {
      if (error instanceof SpecError) errors.push({ severity: 'error', message: `New spec: ${error.message}`, where: 'new' });
      else throw error;
    }
    if (errors.length > 0) return { errors };
    const oldBuilt = buildIr(oldDoc, { specText: oldText });
    const newBuilt = buildIr(newDoc, { specText: newText });
    for (const d of oldBuilt.diagnostics) if (d.severity === 'error') errors.push({ ...d, message: `Old spec: ${d.message}` });
    for (const d of newBuilt.diagnostics) if (d.severity === 'error') errors.push({ ...d, message: `New spec: ${d.message}` });
    if (errors.length > 0 || !oldBuilt.ir || !newBuilt.ir) return { errors };
    return { oldIr: oldBuilt.ir, newIr: newBuilt.ir };
  };
  const result = parseBoth();
  if (result.errors) return { diagnostics: result.errors, changes: [], breaking: 0, features: 0 };
  return diffIr(result.oldIr, result.newIr);
}

export function docsFromText(specText) {
  const doc = loadSpec(specText);
  const { ir, diagnostics } = buildIr(doc, { specText });
  if (!ir) return { markdown: null, diagnostics };
  return { markdown: renderDocs(ir), diagnostics };
}

// Flattens generated output into an archive: <target>/<path> plus docs.
export function buildArchive(result) {
  const files = {};
  for (const [targetId, target] of Object.entries(result.targets ?? {})) {
    for (const [path, content] of Object.entries(target.files ?? {})) {
      files[`${targetId}/${path}`] = content;
    }
  }
  if (result.ir) {
    files['docs/api-reference.md'] = renderDocs(result.ir);
    files['ir.json'] = JSON.stringify(result.ir, null, 2) + '\n';
  }
  return files;
}

export function archiveBytes(result) {
  return createZip(buildArchive(result));
}
