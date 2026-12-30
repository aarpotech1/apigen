// Breaking-change and feature diff between two IRs.

export function diffIr(oldIr, newIr) {
  const changes = [];
  const add = (severity, kind, subject, message) => changes.push({ severity, kind, subject, message });

  const opKey = (op) => `${op.method.toUpperCase()} ${op.path}`;
  const oldOps = new Map(oldIr.operations.map((o) => [opKey(o), o]));
  const newOps = new Map(newIr.operations.map((o) => [opKey(o), o]));

  for (const [key, op] of oldOps) {
    if (!newOps.has(key)) add('breaking', 'operation_removed', key, `Removed operation ${key} (${op.id}).`);
  }
  for (const [key, op] of newOps) {
    if (!oldOps.has(key)) add('feature', 'operation_added', key, `Added operation ${key} (${op.id}).`);
  }

  for (const [key, oldOp] of oldOps) {
    const newOp = newOps.get(key);
    if (!newOp) continue;

    const oldSec = new Set(oldOp.security ?? []);
    const newSec = new Set(newOp.security ?? []);
    for (const s of newSec) {
      if (!oldSec.has(s)) add('breaking', 'auth_added', key, `${key}: now requires security scheme "${s}".`);
    }
    for (const s of oldSec) {
      if (!newSec.has(s)) add('feature', 'auth_removed', key, `${key}: no longer requires security scheme "${s}".`);
    }
    if (!oldOp.deprecated && newOp.deprecated) add('info', 'operation_deprecated', key, `${key} is now deprecated.`);

    const pKey = (p) => `${p.in}:${p.name}`;
    const oldParams = new Map((oldOp.params ?? []).map((p) => [pKey(p), p]));
    const newParams = new Map((newOp.params ?? []).map((p) => [pKey(p), p]));
    for (const [pk, p] of oldParams) {
      const np = newParams.get(pk);
      if (!np) {
        add('breaking', 'parameter_removed', `${key} ${pk}`, `${key}: removed ${p.in} parameter "${p.name}".`);
        continue;
      }
      if (!p.required && np.required) {
        add('breaking', 'parameter_required', `${key} ${pk}`, `${key}: ${p.in} parameter "${p.name}" is now required.`);
      }
      if (p.required && !np.required) {
        add('feature', 'parameter_optional', `${key} ${pk}`, `${key}: ${p.in} parameter "${p.name}" is now optional.`);
      }
      if (!sameType(p.type, np.type)) {
        add('breaking', 'parameter_type', `${key} ${pk}`, `${key}: ${p.in} parameter "${p.name}" changed type from ${typeLabel(p.type)} to ${typeLabel(np.type)}.`);
      }
    }
    for (const [pk, p] of newParams) {
      if (oldParams.has(pk)) continue;
      add(p.required ? 'breaking' : 'feature', 'parameter_added', `${key} ${pk}`, `${key}: added ${p.required ? 'required' : 'optional'} ${p.in} parameter "${p.name}".`);
    }

    if (oldOp.body && !newOp.body) {
      add('breaking', 'body_removed', key, `${key}: request body removed.`);
    } else if (!oldOp.body && newOp.body) {
      add(newOp.body.required ? 'breaking' : 'feature', 'body_added', key, `${key}: added a ${newOp.body.required ? 'required' : 'optional'} request body.`);
    } else if (oldOp.body && newOp.body) {
      if (!oldOp.body.required && newOp.body.required) {
        add('breaking', 'body_required', key, `${key}: request body is now required.`);
      }
      if (oldOp.body.required && !newOp.body.required) {
        add('feature', 'body_optional', key, `${key}: request body is now optional.`);
      }
      if (!sameType(oldOp.body.type, newOp.body.type)) {
        add('breaking', 'body_type', key, `${key}: request body changed type from ${typeLabel(oldOp.body.type)} to ${typeLabel(newOp.body.type)}.`);
      }
    }

    const oldResp = new Map(oldOp.responses.map((r) => [r.status, r]));
    const newResp = new Map(newOp.responses.map((r) => [r.status, r]));
    for (const [status, r] of oldResp) {
      const nr = newResp.get(status);
      if (!nr) {
        add('breaking', 'response_removed', `${key} ${status}`, `${key}: removed response ${status}.`);
        continue;
      }
      if (!sameType(r.type, nr.type)) {
        add('breaking', 'response_type', `${key} ${status}`, `${key}: response ${status} changed type from ${typeLabel(r.type)} to ${typeLabel(nr.type)}.`);
      }
    }
    for (const [status] of newResp) {
      if (!oldResp.has(status)) add('feature', 'response_added', `${key} ${status}`, `${key}: added response ${status}.`);
    }
  }

  for (const [name, oldDef] of Object.entries(oldIr.types)) {
    const newDef = newIr.types[name];
    if (!newDef) {
      add('breaking', 'type_removed', name, `Removed type ${name}.`);
      continue;
    }
    if (oldDef.kind !== newDef.kind) {
      add('breaking', 'type_kind', name, `Type ${name} changed from ${oldDef.kind} to ${newDef.kind}.`);
      continue;
    }
    if (oldDef.kind === 'object') {
      const oldProps = new Map((oldDef.properties ?? []).map((p) => [p.name, p]));
      const newProps = new Map((newDef.properties ?? []).map((p) => [p.name, p]));
      for (const [prop, p] of oldProps) {
        const np = newProps.get(prop);
        if (!np) {
          add('breaking', 'property_removed', `${name}.${prop}`, `Type ${name}: removed property "${prop}".`);
          continue;
        }
        if (!p.required && np.required) add('breaking', 'property_required', `${name}.${prop}`, `Type ${name}: property "${prop}" is now required.`);
        if (p.required && !np.required) add('feature', 'property_optional', `${name}.${prop}`, `Type ${name}: property "${prop}" is now optional.`);
        if (!sameType(p.type, np.type)) {
          add('breaking', 'property_type', `${name}.${prop}`, `Type ${name}: property "${prop}" changed type from ${typeLabel(p.type)} to ${typeLabel(np.type)}.`);
        }
      }
      for (const [prop, p] of newProps) {
        if (oldProps.has(prop)) continue;
        add(p.required ? 'breaking' : 'feature', 'property_added', `${name}.${prop}`, `Type ${name}: added ${p.required ? 'required' : 'optional'} property "${prop}".`);
      }
    } else if (oldDef.kind === 'enum') {
      const oldVals = new Set((oldDef.values ?? []).map((v) => JSON.stringify(v)));
      const newVals = new Set((newDef.values ?? []).map((v) => JSON.stringify(v)));
      for (const v of oldVals) if (!newVals.has(v)) add('breaking', 'enum_value_removed', name, `Type ${name}: removed enum value ${v}.`);
      for (const v of newVals) if (!oldVals.has(v)) add('feature', 'enum_value_added', name, `Type ${name}: added enum value ${v}.`);
    } else if (oldDef.kind === 'union') {
      const oldMembers = new Set((oldDef.members ?? []).map((m) => JSON.stringify(m)));
      const newMembers = new Set((newDef.members ?? []).map((m) => JSON.stringify(m)));
      for (const m of oldMembers) if (!newMembers.has(m)) add('breaking', 'union_member_removed', name, `Type ${name}: removed union variant ${typeLabel(JSON.parse(m))}.`);
      for (const m of newMembers) if (!oldMembers.has(m)) add('feature', 'union_member_added', name, `Type ${name}: added union variant ${typeLabel(JSON.parse(m))}.`);
    } else if (oldDef.kind === 'alias') {
      if (!sameType(oldDef.type, newDef.type)) {
        add('breaking', 'alias_type', name, `Type ${name} changed from ${typeLabel(oldDef.type)} to ${typeLabel(newDef.type)}.`);
      }
    }
  }
  for (const name of Object.keys(newIr.types)) {
    if (!oldIr.types[name]) add('feature', 'type_added', name, `Added type ${name}.`);
  }

  const breaking = changes.filter((c) => c.severity === 'breaking').length;
  return { changes, breaking, features: changes.filter((c) => c.severity === 'feature').length };
}

function sameType(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function typeLabel(t) {
  if (!t || typeof t !== 'object') return 'unknown';
  switch (t.t) {
    case 'string': case 'number': case 'integer': case 'boolean': case 'unknown': case 'void':
      return t.t;
    case 'ref': return t.name;
    case 'array': return `Array<${typeLabel(t.items)}>`;
    case 'map': return `Map<string, ${typeLabel(t.values)}>`;
    case 'nullable': return `${typeLabel(t.inner)} | null`;
    case 'union': return (t.members ?? []).map(typeLabel).join(' | ');
    case 'literal': return JSON.stringify(t.value);
    case 'object': return '{ ... }';
    default: return 'unknown';
  }
}
