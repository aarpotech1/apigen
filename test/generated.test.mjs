// Compiles the generated clients with each language's own toolchain, so
// generation bugs that only show up at compile time are caught too. A test is
// skipped (not failed) when its toolchain is not installed on the machine.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateFromText } from '../src/generate.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const example = readFileSync(path.join(root, 'examples', 'petstore.yaml'), 'utf8');

function available(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  return result.status === 0;
}

function tempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'apigen-compile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeTree(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const dest = path.join(dir, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  }
}

function run(command, args, cwd) {
  return spawnSync(command, args, { encoding: 'utf8', cwd, env: process.env });
}

test('generated Python package imports and compiles (python3)', { skip: !available('python3', ['--version']) }, (t) => {
  const generated = generateFromText({ specText: example, targets: ['python'], packageName: 'Petstore' });
  const files = generated.targets.python.files;
  const dir = tempDir(t);
  writeTree(dir, files);

  const compile = run('python3', ['-m', 'compileall', '-q', 'petstore_client'], dir);
  assert.equal(compile.status, 0, compile.stderr);

  const smoke = run(
    'python3',
    [
      '-c',
      [
        'import petstore_client',
        'from petstore_client import ApiClient, ApiError',
        'from petstore_client.models import Pet, NewPet, Dog, PetStatus, SearchResult',
        'client = ApiClient(base_url="https://example.test")',
        'assert client.base_url == "https://example.test"',
        'assert hasattr(client, "get_pet_by_id") and hasattr(client, "list_pets") and hasattr(client, "search")',
        'print("ok")',
      ].join('\n'),
    ],
    dir
  );
  assert.equal(smoke.status, 0, smoke.stderr);
  assert.equal(smoke.stdout.trim(), 'ok');
});

test('generated Go module builds and vets cleanly (go)', { skip: !available('go', ['version']) }, (t) => {
  const generated = generateFromText({ specText: example, targets: ['go'], packageName: 'Petstore' });
  const files = generated.targets.go.files;
  const dir = tempDir(t);
  writeTree(dir, files);

  const build = run('go', ['build', './...'], dir);
  assert.equal(build.status, 0, build.stderr);
  const vet = run('go', ['vet', './...'], dir);
  assert.equal(vet.status, 0, vet.stderr);
});

test('generated TypeScript client type-checks (tsc)', { skip: !available('tsc', ['--version']) }, (t) => {
  const generated = generateFromText({ specText: example, targets: ['typescript'], packageName: 'Petstore' });
  const files = generated.targets.typescript.files;
  const dir = tempDir(t);
  writeTree(dir, files);

  const check = run(
    'tsc',
    [
      '--noEmit',
      '--strict',
      '--skipLibCheck',
      '--target',
      'ES2022',
      '--module',
      'ESNext',
      '--moduleResolution',
      'bundler',
      '--lib',
      'ES2022,DOM',
      'src/index.ts',
    ],
    dir
  );
  assert.equal(check.status, 0, check.stdout + check.stderr);
});

test('generated TypeScript client works at runtime against a fake fetch (node)', { skip: !available('node', ['--version']) }, (t) => {
  const probe = spawnSync('node', ['--experimental-strip-types', '--version'], { encoding: 'utf8' });
  if (probe.status !== 0) return; // Node too old to run TypeScript directly: skip.

  const generated = generateFromText({ specText: example, targets: ['typescript'], packageName: 'Petstore' });
  const files = generated.targets.typescript.files;
  const dir = tempDir(t);
  writeTree(dir, files);

  const script = path.join(dir, 'smoke.mjs');
  writeFileSync(
    script,
    [
      'import assert from "node:assert/strict";',
      'import { ApiClient, ApiError } from "./src/client.ts";',
      'const calls = [];',
      'const fakeFetch = async (url, init) => {',
      '  calls.push({ url: String(url), init });',
      '  if (String(url).includes("/pets/404")) {',
      '    return new Response(JSON.stringify({ code: 404, message: "nope" }), { status: 404, statusText: "Not Found", headers: { "content-type": "application/json" } });',
      '  }',
      '  return new Response(JSON.stringify({ id: 1, name: "Rex", status: "available" }), { status: 200, headers: { "content-type": "application/json" } });',
      '};',
      'const client = new ApiClient({ auth: { bearerAuth: "token-123" }, fetch: fakeFetch });',
      'const pet = await client.getPetById({ petId: 1, xRequestId: "trace-1" });',
      'assert.equal(pet.name, "Rex");',
      'assert.equal(calls[0].url, "https://api.petstore.example/v1/pets/1");',
      'assert.equal(calls[0].init.headers.Authorization, "Bearer token-123");',
      'assert.equal(calls[0].init.headers["X-Request-Id"], "trace-1");',
      'await client.listPets({ limit: 5, tags: ["a", "b"] });',
      'assert.equal(calls[1].url, "https://api.petstore.example/v1/pets?limit=5&tags=a&tags=b");',
      'await client.createPet({ body: { name: "Rex" } });',
      'assert.equal(calls[2].init.method, "POST");',
      'assert.equal(calls[2].init.body, JSON.stringify({ name: "Rex" }));',
      'await client.deletePet({ petId: 1 });',
      'assert.equal(calls[3].init.method, "DELETE");',
      'await assert.rejects(() => client.getPetById({ petId: 404 }), (error) => error instanceof ApiError && error.status === 404 && error.body.message === "nope");',
      'await assert.rejects(() => new ApiClient({ fetch: fakeFetch }).getPetById({ petId: 1 }), /Missing credentials/);',
      'console.log("ok");',
    ].join('\n')
  );

  const result = run('node', ['--experimental-strip-types', script], dir);
  if (result.status !== 0 && /ERR_UNKNOWN_FILE_EXTENSION|Unknown file extension/.test(result.stderr)) return;
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'ok');
});
