#!/usr/bin/env node
// apigen CLI: generate | diff | check

import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { parseYaml } from '../src/yaml.js';
import {
  generateFromText,
  normalizeTargets,
  diffSpecs,
  docsFromText,
  TARGETS,
  GENERATOR,
} from '../src/generate.js';

const HELP = `apigen ${GENERATOR.version} — generate typed API clients from an OpenAPI 3.x spec

Usage:
  apigen generate --spec <file> [--language ts,py,go] [--out <dir>] [--package <name>] [--docs]
  apigen diff --old <file> --new <file> [--json] [--fail-on-breaking]
  apigen check --spec <file> [--baseline <file>] [--json]
  apigen --help | --version

Config (optional): apigen.yaml at the repo root
  languages: [typescript, python, go]
  out: sdks
  package: my-service

Targets: typescript (ts), python (py), go
`;

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    } else if (token === '-h') {
      args.help = true;
    } else {
      args._.push(token);
    }
  }
  return args;
}

function loadConfig(explicitPath) {
  const candidates = explicitPath ? [explicitPath] : ['apigen.yaml', 'apigen.yml'];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const parsed = parseYaml(readFileSync(candidate, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    throw new Error(`Config file ${candidate} must be a YAML mapping.`);
  }
  return {};
}

function readSpec(file) {
  if (!file || file === true) throw new Error('Missing --spec <file>');
  return readFileSync(file, 'utf8');
}

function printDiagnostics(diagnostics) {
  for (const d of diagnostics ?? []) {
    const where = d.where ? `[${d.where}] ` : '';
    const label = d.severity === 'error' ? 'error' : d.severity === 'warning' ? 'warning' : 'info';
    console.error(`${label}: ${where}${d.message}`);
  }
}

function writeFiles(baseDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const dest = path.join(baseDir, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  }
}

function cmdGenerate(args) {
  const config = loadConfig(args.config);
  const specPath = args.spec;
  const specText = readSpec(specPath);
  const languageArg = args.language ?? args.languages ?? (Array.isArray(config.languages) ? config.languages.join(',') : config.languages);
  const requested = languageArg
    ? String(Array.isArray(languageArg) ? languageArg.join(',') : languageArg).split(',').map((s) => s.trim()).filter(Boolean)
    : ['typescript'];
  const normalized = normalizeTargets(requested);
  for (const bad of normalized.unknown) {
    console.error(`warning: unknown target "${bad}" (known: ${Object.keys(TARGETS).join(', ')})`);
  }
  if (normalized.ids.length === 0) throw new Error('No valid targets selected.');
  const outDir = typeof args.out === 'string' ? args.out : typeof config.out === 'string' ? config.out : 'sdks';
  const packageName = typeof args.package === 'string' ? args.package : typeof config.package === 'string' ? config.package : undefined;

  const result = generateFromText({ specText, targets: normalized.ids, packageName });
  printDiagnostics(result.diagnostics);
  if (!result.ir) {
    console.error('Generation failed: fix the errors above.');
    return 1;
  }
  for (const [targetId, target] of Object.entries(result.targets)) {
    const targetDir = path.join(outDir, targetId);
    writeFiles(targetDir, target.files);
    console.log(`generated ${targetId}: ${Object.keys(target.files).length} files → ${targetDir}`);
  }
  if (args.docs) {
    const docs = docsFromText(specText);
    if (docs.markdown) {
      const docsDir = path.join(outDir, 'docs');
      mkdirSync(docsDir, { recursive: true });
      writeFileSync(path.join(docsDir, 'api-reference.md'), docs.markdown);
      console.log(`generated docs → ${path.join(docsDir, 'api-reference.md')}`);
    }
  }
  const warnings = (result.diagnostics ?? []).filter((d) => d.severity === 'warning').length;
  console.log(`done: ${result.ir.operations.length} operations, ${Object.keys(result.ir.types).length} types${warnings ? `, ${warnings} warning(s)` : ''}.`);
  return 0;
}

function printDiff(result) {
  if (result.changes.length === 0) {
    console.log('No changes between the two specs.');
    return;
  }
  const order = { breaking: 0, feature: 1, info: 2 };
  const sorted = result.changes.slice().sort((a, b) => (order[a.severity] ?? 9) - (order[b.severity] ?? 9));
  for (const change of sorted) {
    const tag = change.severity === 'breaking' ? 'BREAKING' : change.severity === 'feature' ? 'FEATURE ' : 'INFO    ';
    console.log(`${tag} ${change.message}`);
  }
  console.log(`\n${result.breaking} breaking, ${result.features} feature(s).`);
}

function cmdDiff(args) {
  const oldText = readSpec(args.old);
  const newText = readSpec(args.new);
  const result = diffSpecs({ oldText, newText });
  if (result.diagnostics && result.diagnostics.length > 0) {
    printDiagnostics(result.diagnostics);
    return 1;
  }
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printDiff(result);
  }
  return args['fail-on-breaking'] && result.breaking > 0 ? 1 : 0;
}

function cmdCheck(args) {
  const specText = readSpec(args.spec);
  const result = generateFromText({ specText, targets: ['typescript'] });
  const errors = (result.diagnostics ?? []).filter((d) => d.severity === 'error');
  const warnings = (result.diagnostics ?? []).filter((d) => d.severity === 'warning');
  if (args.json) {
    console.log(JSON.stringify({ valid: errors.length === 0, errors, warnings }, null, 2));
  } else {
    printDiagnostics(result.diagnostics);
    if (errors.length === 0) {
      console.log(`spec is valid: ${result.ir.operations.length} operations, ${Object.keys(result.ir.types).length} types, ${warnings.length} warning(s).`);
    }
  }
  if (errors.length > 0) return 1;
  if (typeof args.baseline === 'string') {
    const baselineText = readSpec(args.baseline);
    const diff = diffSpecs({ oldText: baselineText, newText: specText });
    if (diff.diagnostics && diff.diagnostics.length > 0) {
      printDiagnostics(diff.diagnostics);
      return 1;
    }
    if (args.json) {
      console.log(JSON.stringify(diff, null, 2));
    } else {
      printDiff(diff);
    }
    if (diff.breaking > 0) {
      if (!args.json) console.error(`check failed: ${diff.breaking} breaking change(s) against baseline.`);
      return 1;
    }
  }
  return 0;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  if (args.help || args.version || !command) {
    if (args.version) console.log(GENERATOR.version);
    else console.log(HELP);
    return 0;
  }
  try {
    switch (command) {
      case 'generate':
        return cmdGenerate(args);
      case 'diff':
        return cmdDiff(args);
      case 'check':
        return cmdCheck(args);
      default:
        console.error(`Unknown command "${command}".\n`);
        console.error(HELP);
        return 1;
    }
  } catch (error) {
    console.error(`error: ${error.message}`);
    return 1;
  }
}

process.exitCode = main();
