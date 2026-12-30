// Identifier helpers shared by the IR and every language target.

export function words(input) {
  const s = String(input ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return s.split(/[^A-Za-z0-9]+/).filter(Boolean);
}

function capitalize(w) {
  return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
}

export function pascalCase(input) {
  return words(input).map(capitalize).join('');
}

export function camelCase(input) {
  return words(input)
    .map((w, i) => (i === 0 ? w.toLowerCase() : capitalize(w)))
    .join('');
}

export function snakeCase(input) {
  return words(input).map((w) => w.toLowerCase()).join('_');
}

export function kebabCase(input) {
  return words(input).map((w) => w.toLowerCase()).join('-');
}

export const JS_RESERVED = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for',
  'function', 'if', 'import', 'in', 'instanceof', 'new', 'null', 'return', 'super',
  'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with',
  'yield', 'let', 'static', 'implements', 'interface', 'package', 'private',
  'protected', 'public', 'await', 'async',
]);

export const PY_RESERVED = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'class',
  'continue', 'def', 'del', 'elif', 'else', 'except', 'finally', 'for', 'from',
  'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal', 'not', 'or', 'pass',
  'raise', 'return', 'try', 'while', 'with', 'yield',
]);

export function safeJsIdent(name) {
  const id = camelCase(name);
  const base = /^[A-Za-z_$]/.test(id) ? id : `_${id}`;
  if (base === 'constructor') return `${base}_`;
  return JS_RESERVED.has(base) ? `${base}_` : base;
}

export function safePyIdent(name) {
  const id = snakeCase(name) || 'value';
  const base = /^[A-Za-z_]/.test(id) ? id : `_${id}`;
  return PY_RESERVED.has(base) ? `${base}_` : base;
}

// Go exported identifier with the usual initialisms uppercased (petId -> PetID).
const GO_INITIALISMS = new Map([
  ['id', 'ID'], ['api', 'API'], ['http', 'HTTP'], ['https', 'HTTPS'], ['url', 'URL'],
  ['uri', 'URI'], ['json', 'JSON'], ['xml', 'XML'], ['uuid', 'UUID'], ['ip', 'IP'],
  ['sql', 'SQL'], ['html', 'HTML'], ['tls', 'TLS'], ['ttl', 'TTL'], ['sla', 'SLA'],
]);

export function goExported(name) {
  const parts = words(name).map((w) => GO_INITIALISMS.get(w.toLowerCase()) ?? capitalize(w));
  let id = parts.join('');
  if (!id) id = 'Value';
  if (/^[0-9]/.test(id)) id = `T${id}`;
  return id;
}

export function goUnexported(name) {
  const id = goExported(name);
  // Lowercase the leading initialism run (URLPath -> urlPath, PetID -> petID).
  const m = id.match(/^[A-Z]+(?=[A-Z][a-z]|$)/);
  if (m && m[0].length > 1) return m[0].toLowerCase() + id.slice(m[0].length);
  return id.charAt(0).toLowerCase() + id.slice(1);
}
