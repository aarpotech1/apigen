// End-to-end tests for the apigen CLI: every command, exit code and file it writes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  existsSync,
  rmSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'bin', 'apigen.mjs');
const examplePath = path.join(root, 'examples', 'petstore.yaml');
const example = readFileSync(examplePath, 'utf8');
const breakingSpec = example.replace('enum: [available, pending, sold]', 'enum: [available, pending]');

function run(args, options = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    cwd: options.cwd ?? root,
  });
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function tempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'apigen-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function listFiles(dir) {
  const out = [];
  const walk = (current, prefix) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(current, entry.name), rel);
      else out.push(rel);
    }
  };
  if (existsSync(dir)) walk(dir, '');
  return out.sort();
}

test('--version prints the generator version', () => {
  const result = run(['--version']);
  assert.equal(result.code, 0);
  assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+$/);
});

test('--help documents every command', () => {
  const result = run(['--help']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /apigen generate/);
  assert.match(result.stdout, /apigen diff/);
  assert.match(result.stdout, /apigen check/);
});

test('an unknown command exits 1 with usage', () => {
  const result = run(['frobnicate']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Unknown command "frobnicate"/);
});

test('generate writes packages for every requested target', (t) => {
  const out = tempDir(t);
  const result = run(['generate', '--spec', examplePath, '--language', 'ts,py,go', '--out', out, '--package', 'Petstore']);
  assert.equal(result.code, 0, result.stderr);

  const files = listFiles(out);
  assert.ok(files.includes('typescript/src/client.ts'));
  assert.ok(files.includes('typescript/src/types.ts'));
  assert.ok(files.includes('typescript/src/index.ts'));
  assert.ok(files.includes('typescript/package.json'));
  assert.ok(files.includes('typescript/MANIFEST.json'));
  assert.ok(files.includes('python/petstore_client/__init__.py'));
  assert.ok(files.includes('python/petstore_client/client.py'));
  assert.ok(files.includes('python/petstore_client/models.py'));
  assert.ok(files.includes('go/go.mod'));
  assert.ok(files.includes('go/types.go'));
  assert.ok(files.includes('go/client.go'));

  assert.match(result.stdout, /generated typescript/);
  assert.match(result.stdout, /generated python/);
  assert.match(result.stdout, /generated go/);
  assert.match(result.stdout, /done: 5 operations, \d+ types/);

  const manifest = JSON.parse(readFileSync(path.join(out, 'typescript', 'MANIFEST.json'), 'utf8'));
  assert.equal(manifest.generator.name, 'apigen');
  assert.equal(manifest.target, 'typescript');
  assert.match(manifest.specHash, /^[0-9a-f]{64}$/);
});

test('generate is byte-identical across runs', (t) => {
  const first = tempDir(t);
  const second = tempDir(t);
  for (const out of [first, second]) {
    const result = run(['generate', '--spec', examplePath, '--language', 'typescript,python,go', '--out', out]);
    assert.equal(result.code, 0, result.stderr);
  }
  const firstFiles = listFiles(first);
  const secondFiles = listFiles(second);
  assert.deepEqual(firstFiles, secondFiles);
  for (const rel of firstFiles) {
    assert.equal(
      readFileSync(path.join(first, rel), 'utf8'),
      readFileSync(path.join(second, rel), 'utf8'),
      `${rel} differs between runs`
    );
  }
});

test('generate --docs writes the Markdown reference', (t) => {
  const out = tempDir(t);
  const result = run(['generate', '--spec', examplePath, '--language', 'typescript', '--out', out, '--docs']);
  assert.equal(result.code, 0, result.stderr);
  const docs = readFileSync(path.join(out, 'docs', 'api-reference.md'), 'utf8');
  assert.match(docs, /### `GET \/pets` — `listPets`/);
});

test('generate reads apigen.yaml from the working directory', (t) => {
  const dir = tempDir(t);
  writeFileSync(path.join(dir, 'apigen.yaml'), 'languages: [python, go]\nout: sdk\npackage: Petstore\n');
  const result = run(['generate', '--spec', examplePath], { cwd: dir });
  assert.equal(result.code, 0, result.stderr);
  const files = listFiles(path.join(dir, 'sdk'));
  assert.ok(files.includes('python/petstore_client/client.py'));
  assert.ok(files.includes('go/client.go'));
  assert.ok(files.includes('go/go.mod'));
  assert.ok(!files.some((f) => f.startsWith('typescript/')));
});

test('generate fails with a friendly error for an invalid spec', (t) => {
  const dir = tempDir(t);
  const spec = path.join(dir, 'broken.yaml');
  writeFileSync(spec, 'openapi: 3.1.0\ninfo:\n  title: Broken\n');
  const out = path.join(dir, 'out');
  const result = run(['generate', '--spec', spec, '--out', out]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /error: \[paths\] `paths` section is missing\./);
  assert.equal(listFiles(out).length, 0);
});

test('generate warns on unknown targets and still writes the valid ones', (t) => {
  const out = tempDir(t);
  const result = run(['generate', '--spec', examplePath, '--language', 'ts,kotlin', '--out', out]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /unknown target "kotlin"/);
  assert.ok(listFiles(out).includes('typescript/src/client.ts'));
});

test('generate fails when no valid target is selected', (t) => {
  const out = tempDir(t);
  const result = run(['generate', '--spec', examplePath, '--language', 'kotlin', '--out', out]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /No valid targets selected/);
});

test('generate requires --spec', () => {
  const result = run(['generate']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Missing --spec/);
});

test('diff reports breaking changes and new features', (t) => {
  const dir = tempDir(t);
  const older = path.join(dir, 'older.yaml');
  writeFileSync(older, breakingSpec);

  const forward = run(['diff', '--old', older, '--new', examplePath]);
  assert.equal(forward.code, 0, forward.stderr);
  assert.match(forward.stdout, /FEATURE\s+Type PetStatus: added enum value "sold"\./);
  assert.match(forward.stdout, /0 breaking, 1 feature/);

  const backward = run(['diff', '--old', examplePath, '--new', older]);
  assert.equal(backward.code, 0, backward.stderr);
  assert.match(backward.stdout, /BREAKING Type PetStatus: removed enum value "sold"\./);
  assert.match(backward.stdout, /1 breaking, 0 feature/);

  const same = run(['diff', '--old', examplePath, '--new', examplePath]);
  assert.equal(same.code, 0, same.stderr);
  assert.match(same.stdout, /No changes between the two specs\./);
});

test('diff --json emits machine-readable output', (t) => {
  const dir = tempDir(t);
  const older = path.join(dir, 'older.yaml');
  writeFileSync(older, breakingSpec);
  const result = run(['diff', '--old', examplePath, '--new', older, '--json']);
  assert.equal(result.code, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.breaking, 1);
  assert.ok(parsed.changes.some((c) => c.kind === 'enum_value_removed' && c.severity === 'breaking'));
});

test('diff --fail-on-breaking sets the exit code only for breaking changes', (t) => {
  const dir = tempDir(t);
  const older = path.join(dir, 'older.yaml');
  writeFileSync(older, breakingSpec);

  const breaking = run(['diff', '--old', examplePath, '--new', older, '--fail-on-breaking']);
  assert.equal(breaking.code, 1);

  const additive = run(['diff', '--old', older, '--new', examplePath, '--fail-on-breaking']);
  assert.equal(additive.code, 0, additive.stderr);
});

test('check validates the example spec', () => {
  const result = run(['check', '--spec', examplePath]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /spec is valid: 5 operations, \d+ types, 0 warning\(s\)\./);
});

test('check --json reports validity', () => {
  const result = run(['check', '--spec', examplePath, '--json']);
  assert.equal(result.code, 0);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.valid, true);
  assert.deepEqual(parsed.errors, []);
});

test('check fails on an invalid spec', (t) => {
  const dir = tempDir(t);
  const spec = path.join(dir, 'broken.yaml');
  writeFileSync(spec, 'openapi: 3.1.0\ninfo:\n  title: Broken\n');
  const result = run(['check', '--spec', spec]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /error: \[paths\]/);
});

test('check --baseline fails on breaking changes and passes otherwise', (t) => {
  const dir = tempDir(t);
  const baseline = path.join(dir, 'baseline.yaml');
  writeFileSync(baseline, breakingSpec);

  // The current spec only adds an enum value compared to the baseline: not breaking.
  const additive = run(['check', '--spec', examplePath, '--baseline', baseline]);
  assert.equal(additive.code, 0, additive.stderr);
  assert.match(additive.stdout, /FEATURE\s+Type PetStatus: added enum value "sold"\./);

  // Removing an enum value relative to the baseline is breaking.
  const breaking = run(['check', '--spec', baseline, '--baseline', examplePath]);
  assert.equal(breaking.code, 1);
  assert.match(breaking.stdout, /BREAKING Type PetStatus: removed enum value "sold"\./);
  assert.match(breaking.stderr, /check failed: 1 breaking change\(s\) against baseline\./);

  const clean = run(['check', '--spec', examplePath, '--baseline', examplePath]);
  assert.equal(clean.code, 0, clean.stderr);
  assert.match(clean.stdout, /No changes between the two specs\./);
});
