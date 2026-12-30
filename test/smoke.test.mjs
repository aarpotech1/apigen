import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseYaml } from '../src/yaml.js';
import { sha256Hex } from '../src/sha256.js';
import { loadSpec, buildIr, SpecError } from '../src/ir.js';
import { generateFromText, diffSpecs, docsFromText, buildArchive, archiveBytes } from '../src/generate.js';

const example = readFileSync(new URL('../examples/petstore.yaml', import.meta.url), 'utf8');

test('sha256 matches the known vector', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex('').length, 64);
});

test('yaml parser handles block structures, flow collections and block scalars', () => {
  const doc = parseYaml(
    [
      'openapi: 3.1.0',
      'info:',
      '  title: Test API',
      '  version: "1.0"',
      'servers:',
      '  - url: https://example.test/v1',
      'paths:',
      '  /items:',
      '    get:',
      '      parameters:',
      '        - name: q # trailing comment',
      '          in: query',
      '          schema: { type: string, enum: [a, b] }',
      '      responses:',
      "        '200':",
      '          description: ok',
      '          content:',
      '            application/json:',
      '              schema:',
      '                type: array',
      '                items:',
      "                  $ref: '#/components/schemas/Item'",
      'components:',
      '  schemas:',
      '    Item:',
      '      type: object',
      '      required: [id]',
      '      properties:',
      '        id: { type: integer }',
      '        note: |',
      '          multi',
      '          line',
      '        flag: true',
      '        count: 3',
    ].join('\n')
  );
  assert.equal(doc.openapi, '3.1.0');
  assert.equal(doc.info.version, '1.0');
  assert.equal(doc.servers[0].url, 'https://example.test/v1');
  const param = doc.paths['/items'].get.parameters[0];
  assert.equal(param.name, 'q');
  assert.deepEqual(param.schema, { type: 'string', enum: ['a', 'b'] });
  assert.equal(doc.paths['/items'].get.responses['200'].description, 'ok');
  const props = doc.components.schemas.Item.properties;
  assert.deepEqual(props.id, { type: 'integer' });
  assert.equal(props.note, 'multi\nline');
  assert.equal(props.flag, true);
  assert.equal(props.count, 3);
});

test('loadSpec rejects empty input with a friendly error', () => {
  assert.throws(() => loadSpec('   '), SpecError);
});

test('builds an IR from the example spec', () => {
  const result = generateFromText({ specText: example, targets: ['typescript'] });
  const errors = result.diagnostics.filter((d) => d.severity === 'error');
  assert.deepEqual(errors, []);
  const ir = result.ir;
  assert.equal(ir.service.name, 'Petstore');
  assert.equal(ir.service.baseUrl, 'https://api.petstore.example/v1');
  assert.equal(ir.operations.length, 5);
  assert.deepEqual(
    ir.operations.map((o) => o.id),
    ['listPets', 'createPet', 'getPetById', 'deletePet', 'search']
  );
  assert.equal(ir.service.auth.length, 3);

  const pet = ir.types.Pet;
  assert.equal(pet.kind, 'object');
  const owner = pet.properties.find((p) => p.name === 'owner');
  assert.equal(owner.required, false);
  assert.equal(owner.type.t, 'nullable');
  assert.equal(owner.type.inner.t, 'ref');

  const metadata = pet.properties.find((p) => p.name === 'metadata');
  assert.deepEqual(metadata.type, { t: 'map', values: { t: 'string' } });

  const dog = ir.types.Dog;
  assert.equal(dog.kind, 'object');
  assert.ok(dog.properties.some((p) => p.name === 'name'));
  assert.ok(dog.properties.some((p) => p.name === 'breed' && p.required));

  assert.deepEqual(ir.types.PetStatus.values, ['available', 'pending', 'sold']);
  assert.equal(ir.types.SearchResult.kind, 'union');

  const search = ir.operations.find((o) => o.id === 'search');
  assert.deepEqual(search.security, ['apiKey']);
});

test('reports validation errors for a broken spec', () => {
  const result = generateFromText({ specText: 'openapi: 3.1.0\ninfo:\n  title: X\n', targets: ['typescript'] });
  assert.equal(result.ir, null);
  assert.ok(result.diagnostics.some((d) => d.severity === 'error' && /paths/.test(d.message)));
});

test('reports unresolved $refs as errors', () => {
  const broken = example.replace("$ref: '#/components/schemas/Error'", "$ref: '#/components/schemas/Missing'");
  const result = generateFromText({ specText: broken, targets: ['typescript'] });
  assert.equal(result.ir, null);
  assert.ok(result.diagnostics.some((d) => d.severity === 'error' && /Unresolved \$ref/.test(d.message)));
});

test('generation is deterministic across all targets', () => {
  const a = generateFromText({ specText: example, targets: ['typescript', 'python', 'go'], packageName: 'Petstore' });
  const b = generateFromText({ specText: example, targets: ['typescript', 'python', 'go'], packageName: 'Petstore' });
  assert.deepEqual(a.targets, b.targets);
  assert.deepEqual(buildArchive(a), buildArchive(b));
});

test('typescript target emits typed client and models', () => {
  const result = generateFromText({ specText: example, targets: ['typescript'] });
  const files = result.targets.typescript.files;
  const ts = files['src/types.ts'];
  const client = files['src/client.ts'];

  assert.match(ts, /export interface Pet \{/);
  assert.match(ts, /export type PetStatus = "available" \| "pending" \| "sold";/);
  assert.match(ts, /owner\?: User \| null;/);
  assert.match(ts, /metadata\?: Record<string, string>;/);
  assert.match(ts, /export interface Dog \{[^}]*name: string;/s);
  assert.match(ts, /export type SearchResult = Pet \| User;/);

  assert.match(client, /export class ApiClient \{/);
  assert.match(client, /async listPets\(params: ListPetsParams = \{\}, options\?: RequestOptions\): Promise<Array<Pet>> \{/);
  assert.match(client, /async getPetById\(params: GetPetByIdParams, options\?: RequestOptions\): Promise<Pet> \{/);
  assert.match(client, /const urlPath = `\/pets\/\$\{encodeURIComponent\(String\(params\.petId\)\)\}`;/);
  assert.match(client, /export interface GetPetByIdParams \{/);
  assert.match(client, /headers\["X-API-Key"\] = String\(this\.auth\.apiKey\);/);
  assert.match(client, /if \(body !== undefined\) init\.body = JSON\.stringify\(body\);/);
  assert.match(client, /throw new ApiError\(response\.status, data,/);
  assert.match(files['src/index.ts'], /export \* from "\.\/client";/);
  assert.equal(JSON.parse(files['MANIFEST.json']).target, 'typescript');
  assert.equal(JSON.parse(files['MANIFEST.json']).specHash, result.ir.specHash);
});

test('python target emits stdlib client and models', () => {
  const result = generateFromText({ specText: example, targets: ['python'] });
  const files = result.targets.python.files;
  const pkg = 'petstore_client';
  const models = files[`${pkg}/models.py`];
  const client = files[`${pkg}/client.py`];

  assert.match(models, /class PetRequired\(TypedDict\):/);
  assert.match(models, /PetStatus = Literal\["available", "pending", "sold"\]/);
  assert.match(models, /SearchResult = Union\[Pet, User\]/);
  assert.match(client, /class ApiClient:/);
  assert.match(client, /def get_pet_by_id\(/);
  assert.match(client, /def list_pets\(/);
  assert.match(client, /path = f"\/pets\/\{urllib\.parse\.quote\(str\(pet_id\), safe=''\)\}"/);
  assert.match(client, /raise ApiError\(error\.code, payload,/);
  assert.ok(files[`${pkg}/__init__.py`]);
});

test('go target emits structs and client', () => {
  const result = generateFromText({ specText: example, targets: ['go'], packageName: 'Petstore' });
  const files = result.targets.go.files;
  assert.match(files['types.go'], /^package petstore$/m);
  assert.match(files['types.go'], /type Pet struct \{/);
  assert.match(files['types.go'], /ID int64 `json:"id"`/);
  assert.match(files['types.go'], /type PetStatus string/);
  assert.match(files['types.go'], /PetStatusAvailable PetStatus = "available"/);
  assert.match(files['client.go'], /func \(c \*Client\) GetPetByID\(ctx context\.Context, params GetPetByIDParams\) \(Pet, error\) \{/);
  assert.match(files['client.go'], /func \(c \*Client\) DeletePet\(ctx context\.Context, params DeletePetParams\) error \{/);
  assert.match(files['client.go'], /req\.Header\[k\] = header\[k\]/);
  assert.match(files['go.mod'], /^module example\.com\/petstore-client$/m);
});

test('diff detects breaking enum changes and feature additions', () => {
  const narrowed = example.replace('enum: [available, pending, sold]', 'enum: [available, pending]');
  const breaking = diffSpecs({ oldText: example, newText: narrowed });
  assert.equal(breaking.diagnostics, undefined);
  assert.ok(breaking.breaking >= 1);
  assert.ok(breaking.changes.some((c) => c.kind === 'enum_value_removed' && c.severity === 'breaking'));

  const addedParam = example.replace(
    '        - name: tags\n          in: query\n',
    '        - name: owner\n          in: query\n          schema:\n            type: string\n        - name: tags\n          in: query\n'
  );
  const feature = diffSpecs({ oldText: example, newText: addedParam });
  assert.equal(feature.breaking, 0);
  assert.ok(feature.changes.some((c) => c.kind === 'parameter_added' && c.severity === 'feature'));

  const same = diffSpecs({ oldText: example, newText: example });
  assert.equal(same.changes.length, 0);
});

test('docs mention every operation and model', () => {
  const { markdown, diagnostics } = docsFromText(example);
  assert.deepEqual(diagnostics.filter((d) => d.severity === 'error'), []);
  assert.match(markdown, /### `GET \/pets` — `listPets`/);
  assert.match(markdown, /### `Pet`/);
  assert.match(markdown, /\*\*Base URL:\*\* `https:\/\/api\.petstore\.example\/v1`/);
});

test('archive contains targets, docs and the IR as a valid store-only zip', () => {
  const result = generateFromText({ specText: example, targets: ['typescript'] });
  const archive = buildArchive(result);
  assert.ok(archive['typescript/src/client.ts']);
  assert.ok(archive['docs/api-reference.md']);
  assert.ok(JSON.parse(archive['ir.json']).operations.length === 5);
  const bytes = archiveBytes(result);
  assert.equal(bytes[0], 0x50);
  assert.equal(bytes[1], 0x4b);
  assert.equal(bytes[2], 0x03);
  assert.equal(bytes[3], 0x04);
  const text = new TextDecoder().decode(bytes);
  assert.ok(text.includes('typescript/src/types.ts'));
});

test('json specs produce the same IR as yaml specs', () => {
  const doc = parseYaml(example);
  const fromJson = buildIr(doc, { specText: example });
  const fromYaml = generateFromText({ specText: example, targets: ['typescript'] });
  assert.deepEqual(fromJson.ir, fromYaml.ir);
});
