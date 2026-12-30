# apigen

A code generator that turns an OpenAPI 3.x spec into typed client libraries. It reads a spec (YAML or JSON), builds a language-independent intermediate representation (IR), and renders one package per target language from that IR.

```
spec ──> parser ──> IR ──> renderer ──> <target>/ package
                      │
                      └──> docs, diffs, archive
```

## Try it in the browser

Open `index.html` (or the published preview). Paste a spec or tap **Load example**, pick targets, and tap **Generate**. The output tabs show:

- **Files** — every generated file per target, plus `ir.json` and the generated docs.
- **Docs** — an API reference rendered from the IR.
- **Diff** — paste a previous spec to see breaking changes and additions.
- **Diagnostics** — validation errors and warnings.

Everything runs client-side; nothing is uploaded. **Download .zip** saves the whole output.

## CLI

```sh
# generate TypeScript, Python and Go clients into sdks/
node bin/apigen.mjs generate --spec examples/petstore.yaml --language ts,py,go --out sdks --docs

# compare two spec versions
node bin/apigen.mjs diff --old api.old.yaml --new api.yaml

# validate a spec, optionally gating on breaking changes against a baseline
node bin/apigen.mjs check --spec api.yaml --baseline api.baseline.yaml
```

Targets: `typescript` (`ts`), `python` (`py`), `go`. An optional `apigen.yaml` at the repo root can set `languages`, `out`, and `package`:

```yaml
languages: [typescript, go]
out: sdks
package: petstore
```

## What gets generated

| Target | Files | Shape |
| --- | --- | --- |
| TypeScript | `src/types.ts`, `src/client.ts`, `src/index.ts`, `package.json`, `MANIFEST.json`, `README.md` | `interface`/literal-union models, `fetch` client with typed `ApiError`, per-operation params interfaces |
| Python | `<pkg>/models.py`, `<pkg>/client.py`, `<pkg>/__init__.py`, `MANIFEST.json`, `README.md` | `TypedDict`/`Literal` models, stdlib (`urllib`) sync client (Python 3.9+) |
| Go | `types.go`, `client.go`, `go.mod`, `MANIFEST.json`, `README.md` | structs with JSON tags, `net/http` client with `APIError` |

Generated code is deterministic: no timestamps, sorted output, stable naming. Each package carries a `MANIFEST.json` with the generator version and the spec's SHA-256 so consumers can detect staleness.

## Spec support (OpenAPI 3.0 / 3.1)

- Local `#/...` `$ref` resolution (external refs are rejected with an error).
- `allOf` merged into one object; `oneOf`/`anyOf` as unions with `null` variants folded into nullable types.
- Enums, arrays, maps (`additionalProperties`), inline objects/parameterized naming, default values, deprecation.
- Parameters in `path`, `query`, `header`, `cookie`; path-level parameters merged with operation parameters.
- JSON request/response bodies; non-JSON bodies are passed through in TypeScript and Go.
- Security schemes: HTTP bearer/basic, API key (header/query/cookie), OAuth2/OpenID Connect (treated as bearer).

Known limits: external `$ref`s, anchors/aliases/tags in YAML, multipart form serialization, overlays for hand edits, and streaming endpoints.

## Project layout

```
index.html, app.js, styles.css   browser UI
bin/apigen.mjs                   CLI (generate, diff, check)
src/yaml.js                      YAML subset parser
src/sha256.js                    synchronous SHA-256
src/ir.js                        OpenAPI -> IR (validation, refs, naming)
src/targets/{typescript,python,go}.js   language plugins
src/diff.js                      breaking-change diff over IRs
src/docs.js                      Markdown reference from the IR
src/markdown.js, src/zip.js      UI Markdown renderer, deterministic ZIP writer
src/generate.js                  orchestration
examples/petstore.yaml           example spec
test/                            node:test suite (npm test)
```

## Tests

```sh
npm test
```

The suite has three parts, and every one of them runs in CI (`.github/workflows/ci.yml`, Ubuntu with Node 22, Go 1.22, Python 3.11 and a global `tsc`):

- `test/smoke.test.mjs` — the core library: YAML parsing, IR building, validation errors, determinism across targets, target output, diffs, docs and the ZIP archive.
- `test/cli.test.mjs` — the CLI end to end: `generate` (files, `--docs`, `apigen.yaml` config, determinism, bad specs, unknown targets), `diff` (`--json`, `--fail-on-breaking`), `check` (`--json`, `--baseline` gating), `--help`/`--version` and exit codes.
- `test/generated.test.mjs` — compiles the generated clients with their own toolchains: `python3 -m compileall` plus an import/runtime smoke test, `go build` and `go vet`, `tsc --strict --noEmit`, and a Node runtime test against a fake `fetch` that checks URLs, auth headers, query arrays, JSON bodies and `ApiError`. Each test skips itself when its toolchain is not installed.

CI also runs `node bin/apigen.mjs check --spec examples/petstore.yaml` as a final gate.
