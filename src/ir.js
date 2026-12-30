// OpenAPI 3.x -> IR (intermediate representation).
//
// The IR is plain, serializable data that every language target renders from:
//   { generator, specHash, service, types: { Name: TypeDef }, operations: [Operation] }

import { parseYaml } from './yaml.js';
import { sha256Hex } from './sha256.js';
import { camelCase, pascalCase } from './names.js';

export const GENERATOR = { name: 'apigen', version: '0.1.0' };

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

export class SpecError extends Error {}

export function loadSpec(text) {
  const src = String(text ?? '');
  const trimmed = src.trim();
  if (!trimmed) throw new SpecError('Spec is empty.');
  let doc;
  if (trimmed.startsWith('{')) {
    try {
      doc = JSON.parse(trimmed);
    } catch (jsonError) {
      try {
        doc = parseYaml(src);
      } catch {
        throw new SpecError(`Invalid JSON: ${jsonError.message}`);
      }
    }
  } else {
    try {
      doc = parseYaml(src);
    } catch (yamlError) {
      throw new SpecError(`Invalid YAML: ${yamlError.message}`);
    }
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new SpecError('Spec must be a YAML or JSON object.');
  }
  return doc;
}

function componentKeyFromRef(ref) {
  const parts = String(ref).split('/');
  return parts[parts.length - 1].replace(/~1/g, '/').replace(/~0/g, '~');
}

export function buildIr(doc, { specText } = {}) {
  const diagnostics = [];
  const errors = () => diagnostics.filter((d) => d.severity === 'error');
  const err = (message, where) => diagnostics.push({ severity: 'error', message, where });
  const warn = (message, where) => diagnostics.push({ severity: 'warning', message, where });

  if (typeof doc.openapi !== 'string' || !/^3\./.test(doc.openapi)) {
    err('`openapi` must be a 3.x version string (for example "3.1.0").', 'openapi');
  }
  if (!doc.info || typeof doc.info !== 'object') {
    err('`info` section is missing.', 'info');
  } else if (!doc.info.title) {
    warn('`info.title` is missing; using "API".', 'info');
  }
  if (!doc.paths || typeof doc.paths !== 'object' || Array.isArray(doc.paths)) {
    err('`paths` section is missing.', 'paths');
  }

  const builder = new IrBuilder(doc, diagnostics);
  builder.collectAuth();
  if (errors().length === 0) {
    builder.buildTypes();
    builder.buildOperations();
  }

  if (errors().length > 0) {
    return { ir: null, diagnostics };
  }

  const ir = {
    generator: GENERATOR,
    specHash: sha256Hex(String(specText ?? JSON.stringify(doc))),
    service: builder.service(),
    types: builder.types,
    operations: builder.operations,
  };
  return { ir, diagnostics };
}

class IrBuilder {
  constructor(doc, diagnostics) {
    this.doc = doc;
    this.diagnostics = diagnostics;
    this.warn = (message, where) => diagnostics.push({ severity: 'warning', message, where });
    this.types = {};
    this.typeNames = new Set();
    this.refNames = new Map();
    this.operations = [];
    this.operationIds = new Set();
    this.authSchemes = [];
    this.authNames = new Set();
  }

  resolveRef(ref) {
    if (typeof ref !== 'string' || !ref.startsWith('#/')) {
      throw new SpecError(`Unsupported $ref "${ref}" (only local "#/..." references are supported)`);
    }
    const parts = ref.slice(2).split('/').map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
    let cur = this.doc;
    for (const part of parts) {
      if (cur === null || typeof cur !== 'object' || !(part in cur)) {
        throw new SpecError(`Unresolved $ref "${ref}"`);
      }
      cur = cur[part];
    }
    return cur;
  }

  deref(value) {
    let cur = value;
    let guard = 0;
    while (cur && typeof cur === 'object' && typeof cur.$ref === 'string') {
      cur = this.resolveRef(cur.$ref);
      if (++guard > 32) throw new SpecError('Circular $ref chain');
    }
    return cur;
  }

  uniqueTypeName(rawHint) {
    let base = pascalCase(rawHint) || 'Type';
    if (/^[0-9]/.test(base)) base = `T${base}`;
    let name = base;
    let i = 2;
    while (this.typeNames.has(name)) name = `${base}${i++}`;
    this.typeNames.add(name);
    return name;
  }

  ensureRef(ref) {
    const existing = this.refNames.get(ref);
    if (existing) return existing;
    const name = this.uniqueTypeName(componentKeyFromRef(ref));
    this.refNames.set(ref, name);
    this.types[name] = { kind: 'pending', name };
    const schema = this.resolveRef(ref);
    this.types[name] = this.schemaToNamed(schema, name);
    return name;
  }

  // ---- schemas ----

  schemaToNamed(schema, name) {
    const s = schema;
    if (s === null || typeof s !== 'object') {
      return { kind: 'alias', name, type: { t: 'unknown' } };
    }
    const description = typeof s.description === 'string' ? s.description : undefined;
    const deprecated = !!s.deprecated;
    const base = { name, description, deprecated };

    if (typeof s.$ref === 'string') {
      return { kind: 'alias', ...base, type: { t: 'ref', name: this.ensureRef(s.$ref) } };
    }
    if (Array.isArray(s.allOf)) {
      const merged = this.mergeAllOf(s, name);
      return merged;
    }
    if (Array.isArray(s.oneOf) || Array.isArray(s.anyOf)) {
      const members = this.unionMembers(s, name);
      if (members.length === 1) return { kind: 'alias', ...base, type: members[0] };
      // A union that also allows null: keep the union under its own name and
      // alias `name` to an optional reference, so there is no self-reference.
      if (s.nullable === true) {
        const innerName = this.uniqueTypeName(`${name}Union`);
        this.types[innerName] = { kind: 'union', name: innerName, description, deprecated, members };
        return { kind: 'alias', ...base, type: { t: 'nullable', inner: { t: 'ref', name: innerName } } };
      }
      return { kind: 'union', ...base, members };
    }
    if (Array.isArray(s.enum)) {
      return {
        kind: 'enum',
        ...base,
        values: s.enum.slice(),
        valueType: enumValueType(s.enum),
      };
    }
    if ('const' in s) {
      return { kind: 'enum', ...base, values: [s.const], valueType: enumValueType([s.const]) };
    }
    const types = this.schemaTypeNames(s);
    const nonNull = types.filter((t) => t !== 'null');
    const hasNull = types.includes('null') || s.nullable === true;
    if (nonNull.length > 1) {
      const members = nonNull.map((t) => this.schemaToType({ ...s, type: t, nullable: false }, name));
      if (hasNull) {
        const innerName = this.uniqueTypeName(`${name}Union`);
        this.types[innerName] = { kind: 'union', name: innerName, description, deprecated, members };
        return { kind: 'alias', ...base, type: { t: 'nullable', inner: { t: 'ref', name: innerName } } };
      }
      return { kind: 'union', ...base, members };
    }
    const typeName = nonNull[0] ?? (s.properties ? 'object' : s.items ? 'array' : s.additionalProperties !== undefined ? 'object' : 'unknown');
    switch (typeName) {
      case 'object':
        return this.objectToNamed(s, name, base, hasNull);
      case 'array': {
        const items = this.schemaToType(s.items, `${name}Item`);
        const arr = { t: 'array', items };
        return { kind: 'alias', ...base, type: hasNull ? { t: 'nullable', inner: arr } : arr };
      }
      default: {
        const prim = this.primitiveType(s, typeName);
        return { kind: 'alias', ...base, type: hasNull ? { t: 'nullable', inner: prim } : prim };
      }
    }
  }

  objectToNamed(s, name, base, hasNull) {
    const props = s.properties && typeof s.properties === 'object' ? s.properties : null;
    const required = new Set(Array.isArray(s.required) ? s.required : []);
    if (props && Object.keys(props).length > 0) {
      const properties = [];
      for (const [propName, propSchema] of Object.entries(props)) {
        properties.push(this.convertProperty(propName, propSchema, `${name}${pascalCase(propName)}`, required.has(propName)));
      }
      const def = { kind: 'object', ...base, properties };
      if (!hasNull) return def;
      // Nullable object: the struct keeps its own name, `name` becomes an alias.
      const innerName = this.uniqueTypeName(`${name}Value`);
      this.types[innerName] = { kind: 'object', ...base, name: innerName, properties };
      return { kind: 'alias', ...base, type: { t: 'nullable', inner: { t: 'ref', name: innerName } } };
    }
    // No declared properties: a free-form map.
    const addl = s.additionalProperties;
    let values;
    if (addl === undefined || addl === true) values = { t: 'unknown' };
    else if (addl === false) values = { t: 'unknown' };
    else values = this.schemaToType(addl, `${name}Value`);
    const map = { t: 'map', values };
    return { kind: 'alias', ...base, type: hasNull ? { t: 'nullable', inner: map } : map };
  }

  convertProperty(propName, propSchema, hint, required) {
    const prop = { name: propName, type: { t: 'unknown' }, required };
    if (propSchema && typeof propSchema === 'object') {
      if (typeof propSchema.description === 'string') prop.description = propSchema.description;
      if ('default' in propSchema) prop.default = propSchema.default;
      if (propSchema.deprecated) prop.deprecated = true;
      prop.type = this.schemaToType(propSchema, hint);
    } else if (typeof propSchema === 'boolean') {
      prop.type = { t: 'unknown' };
    }
    return prop;
  }

  mergeAllOf(schema, hint) {
    const properties = new Map();
    const required = new Set();
    let additional;
    let description = schema.description;
    let visited = 0;
    const visit = (s, depth) => {
      if (!s || typeof s !== 'object' || depth > 32) return;
      if (typeof s.$ref === 'string') {
        visit(this.resolveRef(s.$ref), depth + 1);
        return;
      }
      if (Array.isArray(s.allOf)) for (const part of s.allOf) visit(part, depth + 1);
      if (s.properties && typeof s.properties === 'object') {
        for (const [k, v] of Object.entries(s.properties)) properties.set(k, v);
        visited++;
      }
      if (Array.isArray(s.required)) for (const r of s.required) required.add(r);
      if (s.additionalProperties !== undefined) additional = s.additionalProperties;
      if (!description && typeof s.description === 'string') description = s.description;
    };
    visit(schema, 0);
    if (properties.size === 0) {
      // allOf over non-object schemas: fall back to a free-form object.
      const type = additional !== undefined && typeof additional === 'object'
        ? { t: 'map', values: this.schemaToType(additional, `${hint}Value`) }
        : { t: 'unknown' };
      return { kind: 'alias', name: hint, type };
    }
    const mergedSchema = {
      type: 'object',
      properties: Object.fromEntries(properties),
      required: Array.from(required),
      description,
    };
    const props = [];
    for (const [propName, propSchema] of properties) {
      props.push(this.convertProperty(propName, propSchema, `${hint}${pascalCase(propName)}`, required.has(propName)));
    }
    return { kind: 'object', name: hint, description, properties: props };
  }

  unionMembers(schema, hint) {
    const rawMembers = Array.isArray(schema.oneOf) ? schema.oneOf : schema.anyOf;
    const members = [];
    let nullable = false;
    rawMembers.forEach((member, i) => {
      if (isNullSchema(member)) { nullable = true; return; }
      members.push(this.schemaToType(member, `${hint}Variant${i + 1}`));
    });
    if (nullable) {
      if (members.length === 1) return [{ t: 'nullable', inner: members[0] }];
      return [{ t: 'nullable', inner: { t: 'union', members } }];
    }
    return members;
  }

  schemaTypeNames(schema) {
    if (Array.isArray(schema.type)) return schema.type.map(String);
    if (typeof schema.type === 'string') return [schema.type];
    if (schema.properties || schema.additionalProperties !== undefined) return ['object'];
    if (schema.items) return ['array'];
    if (Array.isArray(schema.enum)) return [typeof schema.enum[0] === 'number' ? 'number' : typeof schema.enum[0] === 'boolean' ? 'boolean' : 'string'];
    return ['unknown'];
  }

  primitiveType(schema, typeName) {
    const format = typeof schema.format === 'string' ? schema.format : undefined;
    switch (typeName) {
      case 'string': return withFormat({ t: 'string' }, format);
      case 'number': return withFormat({ t: 'number' }, format);
      case 'integer': return withFormat({ t: 'integer' }, format);
      case 'boolean': return { t: 'boolean' };
      case 'null': return { t: 'nullable', inner: { t: 'unknown' } };
      default: return { t: 'unknown' };
    }
  }

  // Returns a type expression for an inline schema.
  schemaToType(schema, hint) {
    if (schema === true || schema === null || schema === undefined) return { t: 'unknown' };
    if (schema === false) return { t: 'unknown' };
    if (typeof schema !== 'object') return { t: 'unknown' };

    if (typeof schema.$ref === 'string') {
      return { t: 'ref', name: this.ensureRef(schema.$ref) };
    }
    if (Array.isArray(schema.allOf)) {
      const name = this.uniqueTypeName(hint);
      this.types[name] = { kind: 'pending', name };
      this.types[name] = this.mergeAllOf(schema, name);
      return { t: 'ref', name };
    }
    if (Array.isArray(schema.oneOf) || Array.isArray(schema.anyOf)) {
      const members = this.unionMembers(schema, hint);
      if (members.length === 0) return { t: 'unknown' };
      if (members.length === 1) return members[0];
      return { t: 'union', members };
    }
    if (Array.isArray(schema.enum)) {
      const name = this.uniqueTypeName(hint);
      this.types[name] = {
        kind: 'enum',
        name,
        description: schema.description,
        deprecated: !!schema.deprecated,
        values: schema.enum.slice(),
        valueType: enumValueType(schema.enum),
      };
      return { t: 'ref', name };
    }
    if ('const' in schema) return { t: 'literal', value: schema.const };

    const types = this.schemaTypeNames(schema);
    const nonNull = types.filter((t) => t !== 'null');
    const hasNull = types.includes('null') || schema.nullable === true;
    if (nonNull.length > 1) {
      const members = nonNull.map((t) => this.schemaToType({ ...schema, type: t, nullable: false }, hint));
      const union = { t: 'union', members };
      return hasNull ? { t: 'nullable', inner: union } : union;
    }
    const typeName = nonNull[0] ?? 'unknown';
    let result;
    if (typeName === 'object') {
      const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
      if (props && Object.keys(props).length > 0) {
        const name = this.uniqueTypeName(hint);
        this.types[name] = { kind: 'pending', name };
        const base = {
          name,
          description: schema.description,
          deprecated: !!schema.deprecated,
        };
        const required = new Set(Array.isArray(schema.required) ? schema.required : []);
        const properties = [];
        for (const [propName, propSchema] of Object.entries(props)) {
          properties.push(this.convertProperty(propName, propSchema, `${name}${pascalCase(propName)}`, required.has(propName)));
        }
        this.types[name] = { kind: 'object', ...base, properties };
        result = { t: 'ref', name };
      } else {
        const addl = schema.additionalProperties;
        const values = addl && typeof addl === 'object' ? this.schemaToType(addl, `${hint}Value`) : { t: 'unknown' };
        result = { t: 'map', values };
      }
    } else if (typeName === 'array') {
      result = { t: 'array', items: this.schemaToType(schema.items, `${hint}Item`) };
    } else {
      result = this.primitiveType(schema, typeName);
    }
    return hasNull ? { t: 'nullable', inner: result } : result;
  }

  // ---- components ----

  buildTypes() {
    const schemas = this.doc.components && this.doc.components.schemas;
    if (!schemas || typeof schemas !== 'object') return;
    for (const key of Object.keys(schemas).sort()) {
      const ref = `#/components/schemas/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`;
      try {
        this.ensureRef(ref);
      } catch (e) {
        if (e instanceof SpecError) {
          this.diagnostics.push({ severity: 'error', message: e.message, where: `components.schemas.${key}` });
        } else {
          throw e;
        }
      }
    }
  }

  collectAuth() {
    const schemes = this.doc.components && this.doc.components.securitySchemes;
    if (!schemes || typeof schemes !== 'object') return;
    for (const key of Object.keys(schemes).sort()) {
      const raw = schemes[key];
      if (!raw || typeof raw !== 'object') continue;
      const type = String(raw.type ?? '');
      const scheme = { name: key, type, description: typeof raw.description === 'string' ? raw.description : undefined };
      if (type === 'http') {
        scheme.scheme = String(raw.scheme ?? '').toLowerCase();
        if (scheme.scheme !== 'bearer' && scheme.scheme !== 'basic') {
          this.warn(`Unsupported HTTP auth scheme "${raw.scheme}" on "${key}"; treated as bearer.`, `components.securitySchemes.${key}`);
          scheme.scheme = 'bearer';
        }
      } else if (type === 'apiKey') {
        scheme.in = ['header', 'query', 'cookie'].includes(raw.in) ? raw.in : 'header';
        scheme.paramName = typeof raw.name === 'string' && raw.name ? raw.name : key;
      } else if (type === 'oauth2' || type === 'openIdConnect') {
        scheme.scheme = 'bearer';
      } else {
        this.warn(`Unsupported security scheme type "${raw.type}" on "${key}"; treated as bearer token.`, `components.securitySchemes.${key}`);
        scheme.type = 'http';
        scheme.scheme = 'bearer';
      }
      this.authSchemes.push(scheme);
      this.authNames.add(key);
    }
  }

  service() {
    const info = this.doc.info ?? {};
    const servers = Array.isArray(this.doc.servers) ? this.doc.servers : [];
    let baseUrl = '';
    if (servers.length > 0 && servers[0] && typeof servers[0].url === 'string') {
      baseUrl = servers[0].url.replace(/\{([^}]+)\}/g, (match, name) => {
        const variable = servers[0].variables && servers[0].variables[name];
        return variable && variable.default !== undefined ? String(variable.default) : match;
      });
    }
    return {
      name: String(info.title ?? 'API'),
      version: String(info.version ?? '0.0.0'),
      description: typeof info.description === 'string' ? info.description : undefined,
      baseUrl,
      auth: this.authSchemes,
    };
  }

  // ---- operations ----

  buildOperations() {
    const paths = this.doc.paths ?? {};
    for (const path of Object.keys(paths)) {
      if (path.startsWith('x-')) continue;
      const rawItem = paths[path];
      let pathItem;
      try {
        pathItem = this.deref(rawItem);
      } catch (e) {
        if (e instanceof SpecError) {
          this.diagnostics.push({ severity: 'error', message: e.message, where: `paths.${path}` });
          continue;
        }
        throw e;
      }
      if (!pathItem || typeof pathItem !== 'object') continue;
      const sharedParams = Array.isArray(pathItem.parameters) ? pathItem.parameters : [];
      for (const method of HTTP_METHODS) {
        const op = pathItem[method];
        if (!op || typeof op !== 'object') continue;
        try {
          this.operations.push(this.buildOperation(path, method, op, sharedParams));
        } catch (e) {
          if (e instanceof SpecError) {
            this.diagnostics.push({ severity: 'error', message: e.message, where: `${method.toUpperCase()} ${path}` });
          } else {
            throw e;
          }
        }
      }
    }
  }

  buildOperation(path, method, op, sharedParams) {
    if (!path.startsWith('/')) {
      throw new SpecError(`Path "${path}" must start with "/"`);
    }
    let id = typeof op.operationId === 'string' ? op.operationId.trim() : '';
    const where = `${method.toUpperCase()} ${path}`;
    if (!id) {
      id = deriveOperationId(method, path);
      this.warn(`Missing operationId; derived "${id}".`, where);
    }
    id = camelCase(id) || deriveOperationId(method, path);
    if (this.operationIds.has(id)) {
      this.diagnostics.push({ severity: 'error', message: `Duplicate operationId "${id}".`, where });
      let i = 2;
      while (this.operationIds.has(`${id}${i}`)) i++;
      id = `${id}${i}`;
    }
    this.operationIds.add(id);

    const opPascal = pascalCase(id);

    const paramMap = new Map();
    for (const rawParam of sharedParams) {
      const p = this.buildParam(rawParam, opPascal);
      paramMap.set(`${p.in}:${p.name}`, p);
    }
    if (Array.isArray(op.parameters)) {
      for (const rawParam of op.parameters) {
        const p = this.buildParam(rawParam, opPascal);
        paramMap.set(`${p.in}:${p.name}`, p);
      }
    }
    const params = Array.from(paramMap.values());

    // Path template check.
    const templateNames = [];
    const re = /\{([^}]+)\}/g;
    let m;
    while ((m = re.exec(path))) templateNames.push(m[1]);
    for (const tpl of templateNames) {
      if (!params.some((p) => p.in === 'path' && p.name === tpl)) {
        throw new SpecError(`Path parameter "{${tpl}}" is used in the path but not declared.`);
      }
    }
    for (const p of params) {
      if (p.in === 'path' && !templateNames.includes(p.name)) {
        this.warn(`Path parameter "${p.name}" is declared but not present in the path template.`, where);
      }
    }

    let body = null;
    if (op.requestBody !== undefined) {
      const rb = this.deref(op.requestBody);
      if (rb && typeof rb === 'object') {
        const { contentType, schema } = pickContent(rb.content);
        if (contentType) {
          body = {
            required: !!rb.required,
            contentType,
            type: schema ? this.schemaToType(schema, `${opPascal}Request`) : { t: 'unknown' },
            description: typeof rb.description === 'string' ? rb.description : undefined,
          };
        }
      }
    }

    const responses = [];
    const rawResponses = op.responses && typeof op.responses === 'object' ? op.responses : {};
    for (const status of sortStatuses(Object.keys(rawResponses))) {
      const resp = this.deref(rawResponses[status]);
      if (!resp || typeof resp !== 'object') continue;
      const { schema } = pickContent(resp.content);
      let type = { t: 'void' };
      if (schema) {
        type = this.schemaToType(schema, `${opPascal}Response${pascalCase(status)}`);
      }
      responses.push({
        status,
        type,
        description: typeof resp.description === 'string' ? resp.description : undefined,
      });
    }
    if (!responses.some((r) => /^2/.test(r.status) || r.status === 'default')) {
      this.warn('Operation has no 2xx response.', where);
    }

    const security = this.operationSecurity(op, where);

    return {
      id,
      method,
      path,
      summary: typeof op.summary === 'string' ? op.summary : undefined,
      description: typeof op.description === 'string' ? op.description : undefined,
      deprecated: !!op.deprecated,
      tags: Array.isArray(op.tags) ? op.tags.map(String) : [],
      params,
      body,
      responses,
      security,
    };
  }

  operationSecurity(op, where) {
    const requirements = op.security !== undefined ? op.security : this.doc.security;
    if (!Array.isArray(requirements) || requirements.length === 0) return [];
    const first = requirements[0];
    if (!first || typeof first !== 'object') return [];
    const names = Object.keys(first);
    for (const name of names) {
      if (!this.authNames.has(name)) {
        this.warn(`Security requirement "${name}" is not defined in components.securitySchemes.`, where);
      }
    }
    return names;
  }

  buildParam(rawParam, opPascal) {
    const p = this.deref(rawParam);
    if (!p || typeof p !== 'object') throw new SpecError('Malformed parameter definition');
    const name = typeof p.name === 'string' ? p.name : '';
    const loc = String(p.in ?? '');
    if (!name) throw new SpecError('Parameter is missing a name');
    if (!['path', 'query', 'header', 'cookie'].includes(loc)) {
      throw new SpecError(`Parameter "${name}" has unsupported location "${p.in}"`);
    }
    const required = loc === 'path' ? true : !!p.required;
    let schema = p.schema;
    if (!schema) {
      // OpenAPI 3.0 allows type-style parameters without `schema`.
      if (p.type || p.enum || p.items) {
        schema = { type: p.type, format: p.format, enum: p.enum, items: p.items, default: p.default };
      } else if (p.content && typeof p.content === 'object') {
        const picked = pickContent(p.content);
        schema = picked.schema ?? {};
      }
    }
    const hint = `${opPascal}${pascalCase(name)}${loc === 'path' ? 'Path' : loc === 'query' ? 'Query' : loc === 'header' ? 'Header' : 'Cookie'}`;
    const type = this.schemaToType(schema ?? {}, hint);
    const param = {
      name,
      in: loc,
      required,
      type,
      description: typeof p.description === 'string' ? p.description : undefined,
      deprecated: !!p.deprecated,
    };
    const def = schema && typeof schema === 'object' ? schema.default : p.default;
    if (def !== undefined) param.default = def;
    return param;
  }
}

function withFormat(t, format) {
  if (format) t.format = format;
  return t;
}

function isNullSchema(schema) {
  if (!schema || typeof schema !== 'object') return false;
  if (schema.type === 'null') return true;
  if (Array.isArray(schema.type) && schema.type.length === 1 && schema.type[0] === 'null') return true;
  if (schema.enum && Array.isArray(schema.enum) && schema.enum.length === 1 && schema.enum[0] === null) return true;
  return false;
}

function enumValueType(values) {
  if (values.every((v) => typeof v === 'string')) return 'string';
  if (values.every((v) => typeof v === 'number')) return 'number';
  if (values.every((v) => typeof v === 'boolean')) return 'boolean';
  return 'string';
}

function pickContent(content) {
  if (!content || typeof content !== 'object') return { contentType: undefined, schema: undefined };
  const keys = Object.keys(content);
  if (keys.length === 0) return { contentType: undefined, schema: undefined };
  let chosen = keys.find((k) => /^application\/json\b/i.test(k));
  if (!chosen) chosen = keys.find((k) => /\+json\b/i.test(k));
  if (!chosen) chosen = keys[0];
  const entry = content[chosen];
  return { contentType: chosen, schema: entry && typeof entry === 'object' ? entry.schema : undefined };
}

function sortStatuses(statuses) {
  const rank = (s) => {
    if (/^[1-5][0-9][0-9]$/.test(s)) return 1000 + Number(s);
    if (/^[1-5]XX$/i.test(s)) return 2000 + Number(s[0]);
    if (s === 'default') return 3000;
    return 2500;
  };
  return statuses.slice().sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

function deriveOperationId(method, path) {
  const parts = path.split('/').filter((seg) => seg && !/^\{[^}]+\}$/.test(seg));
  const hasParams = /\{[^}]+\}/.test(path);
  const suffix = parts.length === 0 ? 'Root' : parts.join('_');
  const id = `${method}_${suffix}${hasParams && parts.length > 0 ? '_by_id' : ''}`;
  return camelCase(id);
}
