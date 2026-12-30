// Minimal YAML parser covering the subset OpenAPI documents use: block mappings
// and sequences, flow collections, quoted and plain scalars, literal/folded
// block scalars and comments. Anchors, aliases and tags are treated as plain
// text.

export function parseYaml(text) {
  const source = String(text ?? '').replace(/\r\n?/g, '\n').replace(/\t/g, '  ');
  const rawLines = source.split('\n');
  const lines = [];
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    if (/^\s*(#.*)?$/.test(raw)) continue;
    if (/^\s*(---|\.\.\.)(\s+#.*)?\s*$/.test(raw)) continue;
    const indent = raw.match(/^ */)[0].length;
    const content = stripComment(raw.slice(indent)).replace(/\s+$/, '');
    if (content === '') continue;
    lines.push({ indent, content, lineNo: i });
  }
  const state = { lines, pos: 0, source: rawLines };
  if (lines.length === 0) return null;
  const value = parseBlock(state, lines[0].indent);
  if (state.pos < lines.length) {
    fail('Unexpected content', lines[state.pos]);
  }
  return value;
}

function fail(message, line) {
  const where = line ? ` (line ${line.lineNo + 1})` : '';
  throw new Error(`${message}${where}`);
}

function stripComment(s) {
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (quote === '"' && ch === '\\') { i++; continue; }
      if (quote === "'" && ch === "'" && s[i + 1] === "'") { i++; continue; }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || s[i - 1] === ' ')) {
      return s.slice(0, i);
    }
  }
  return s;
}

function isSequenceItem(content) {
  return content === '-' || content.startsWith('- ');
}

function splitKey(content) {
  let quote = null;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (quote) {
      if (quote === '"' && ch === '\\') { i++; continue; }
      if (quote === "'" && ch === "'" && content[i + 1] === "'") { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === ':' && (i + 1 === content.length || content[i + 1] === ' ')) {
      const rawKey = content.slice(0, i).trim();
      if (!rawKey) return null;
      return { key: parseKeyText(rawKey, 0).value, rest: content.slice(i + 1).trim() };
    }
  }
  return null;
}

function parseKeyText(raw, start) {
  if (raw[start] === '"' || raw[start] === "'") {
    const q = parseQuotedString(raw, start);
    return { value: q.value, pos: q.pos };
  }
  return { value: raw.slice(start).trim(), pos: raw.length };
}

function parseBlock(state, indent) {
  const line = state.lines[state.pos];
  if (!line) return null;
  if (isSequenceItem(line.content)) return parseSequence(state, indent);
  if (splitKey(line.content)) return parseMapping(state, indent);
  state.pos++;
  return parseFlowValue(state, line.content, line);
}

function parseMapping(state, indent) {
  const map = {};
  while (state.pos < state.lines.length) {
    const line = state.lines[state.pos];
    if (line.indent < indent) break;
    if (line.indent > indent) fail('Unexpected indentation', line);
    const kv = splitKey(line.content);
    if (!kv) break;
    state.pos++;
    let value;
    if (kv.rest === '') {
      const next = state.lines[state.pos];
      if (next && next.indent > indent) {
        value = parseBlock(state, next.indent);
      } else if (next && next.indent === indent && isSequenceItem(next.content)) {
        value = parseSequence(state, indent);
      } else {
        value = null;
      }
    } else if (/^[|>][+-]?$/.test(kv.rest)) {
      value = parseBlockScalar(state, line, kv.rest);
    } else {
      value = parseFlowValue(state, kv.rest, line);
    }
    map[kv.key] = value;
  }
  return map;
}

function parseSequence(state, indent) {
  const seq = [];
  while (state.pos < state.lines.length) {
    const line = state.lines[state.pos];
    if (line.indent !== indent || !isSequenceItem(line.content)) break;
    const afterDash = line.content.slice(1);
    const spaces = afterDash.match(/^ */)[0].length;
    const trimmed = afterDash.trim();
    if (trimmed === '') {
      state.pos++;
      const next = state.lines[state.pos];
      if (next && next.indent > indent) seq.push(parseBlock(state, next.indent));
      else seq.push(null);
    } else if (/^[|>][+-]?$/.test(trimmed)) {
      state.pos++;
      seq.push(parseBlockScalar(state, line, trimmed));
    } else if (isSequenceItem(trimmed) || splitKey(trimmed)) {
      const itemIndent = indent + 1 + spaces;
      state.lines[state.pos] = { ...line, indent: itemIndent, content: trimmed };
      seq.push(parseBlock(state, itemIndent));
    } else {
      state.pos++;
      seq.push(parseFlowValue(state, trimmed, line));
    }
  }
  return seq;
}

function parseBlockScalar(state, parentLine, indicator) {
  const folded = indicator[0] === '>';
  const chomp = indicator[1] ?? '';
  const baseIndent = parentLine.indent;
  const raw = state.source;
  const collected = [];
  let blockIndent = null;
  let lineNo = parentLine.lineNo + 1;
  for (; lineNo < raw.length; lineNo++) {
    const text = raw[lineNo];
    if (/^\s*$/.test(text)) { collected.push(''); continue; }
    const ind = text.match(/^ */)[0].length;
    if (ind <= baseIndent) break;
    if (blockIndent === null) blockIndent = ind;
    collected.push(text.slice(Math.min(blockIndent, ind)));
  }
  while (collected.length && collected[collected.length - 1] === '') collected.pop();
  const lastLineNo = lineNo - 1;
  while (state.pos < state.lines.length && state.lines[state.pos].lineNo <= lastLineNo) state.pos++;
  let body = folded ? foldLines(collected) : collected.join('\n');
  if (chomp === '-') body = body.replace(/\n+$/, '');
  else if (chomp !== '+') body = body.replace(/\n+$/, '');
  return body;
}

function foldLines(lines) {
  let out = '';
  for (const line of lines) {
    if (line === '') { out += '\n'; continue; }
    if (out === '' || out.endsWith('\n')) out += line;
    else out += ' ' + line;
  }
  return out;
}

function parseFlowValue(state, text, line) {
  if (text.startsWith('[') || text.startsWith('{')) {
    let combined = text;
    while (!flowBalanced(combined)) {
      const next = state.lines[state.pos];
      if (!next) fail('Unterminated flow collection', line);
      state.pos++;
      combined += ' ' + next.content;
    }
    const parsed = parseFlow(combined, 0);
    return parsed.value;
  }
  if (text.startsWith('"') || text.startsWith("'")) {
    return parseQuotedString(text, 0).value;
  }
  return plainScalar(text);
}

function flowBalanced(s) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (quote === '"' && ch === '\\') { i++; continue; }
      if (quote === "'" && ch === "'" && s[i + 1] === "'") { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') depth--;
  }
  return quote === null && depth <= 0;
}

function skipWs(s, pos) {
  while (pos < s.length && (s[pos] === ' ' || s[pos] === '\n')) pos++;
  return pos;
}

function parseFlow(s, pos) {
  pos = skipWs(s, pos);
  const ch = s[pos];
  if (ch === '[') {
    const arr = [];
    pos++;
    pos = skipWs(s, pos);
    if (s[pos] === ']') return { value: arr, pos: pos + 1 };
    while (pos < s.length) {
      const item = parseFlow(s, pos);
      arr.push(item.value);
      pos = skipWs(s, item.pos);
      if (s[pos] === ',') { pos++; pos = skipWs(s, pos); if (s[pos] === ']') return { value: arr, pos: pos + 1 }; continue; }
      if (s[pos] === ']') return { value: arr, pos: pos + 1 };
      throw new Error(`Expected ',' or ']' in flow sequence`);
    }
    throw new Error('Unterminated flow sequence');
  }
  if (ch === '{') {
    const map = {};
    pos++;
    pos = skipWs(s, pos);
    if (s[pos] === '}') return { value: map, pos: pos + 1 };
    while (pos < s.length) {
      pos = skipWs(s, pos);
      const keyRes = s[pos] === '"' || s[pos] === "'" ? parseQuotedString(s, pos) : parseFlowPlainKey(s, pos);
      let key = keyRes.value;
      pos = skipWs(s, keyRes.pos);
      if (s[pos] !== ':') throw new Error('Expected \':\' in flow mapping');
      pos++;
      const val = parseFlow(s, pos);
      map[key] = val.value;
      pos = skipWs(s, val.pos);
      if (s[pos] === ',') { pos++; pos = skipWs(s, pos); if (s[pos] === '}') return { value: map, pos: pos + 1 }; continue; }
      if (s[pos] === '}') return { value: map, pos: pos + 1 };
      throw new Error(`Expected ',' or '}' in flow mapping`);
    }
    throw new Error('Unterminated flow mapping');
  }
  if (ch === '"' || ch === "'") return parseQuotedString(s, pos);
  let end = pos;
  while (end < s.length && !',[]{}'.includes(s[end])) {
    if (s[end] === ':' && (end + 1 >= s.length || s[end + 1] === ' ')) break;
    end++;
  }
  const raw = s.slice(pos, end).trim();
  return { value: plainScalar(raw), pos: end };
}

function parseFlowPlainKey(s, pos) {
  let end = pos;
  while (end < s.length && s[end] !== ':' && !',{}[]'.includes(s[end])) end++;
  return { value: s.slice(pos, end).trim(), pos: end };
}

function parseQuotedString(s, start) {
  const quote = s[start];
  let out = '';
  let i = start + 1;
  for (; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") {
      if (ch === "'") {
        if (s[i + 1] === "'") { out += "'"; i++; continue; }
        return { value: out, pos: i + 1 };
      }
      out += ch;
    } else {
      if (ch === '"') return { value: out, pos: i + 1 };
      if (ch === '\\') {
        i++;
        const esc = s[i];
        switch (esc) {
          case 'n': out += '\n'; break;
          case 't': out += '\t'; break;
          case 'r': out += '\r'; break;
          case 'b': out += '\b'; break;
          case 'f': out += '\f'; break;
          case '0': out += '\0'; break;
          case 'u': {
            const hex = s.slice(i + 1, i + 5);
            if (/^[0-9a-fA-F]{4}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 4; }
            else out += 'u';
            break;
          }
          case undefined: out += '\\'; break;
          default: if (esc === '"' || esc === '\\' || esc === '/') out += esc; else out += esc;
        }
      } else {
        out += ch;
      }
    }
  }
  return { value: out, pos: i };
}

function plainScalar(text) {
  const t = text.trim();
  if (t === '' || t === 'null' || t === 'Null' || t === 'NULL' || t === '~') return null;
  if (t === 'true' || t === 'True' || t === 'TRUE') return true;
  if (t === 'false' || t === 'False' || t === 'FALSE') return false;
  if (/^[-+]?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][-+]?[0-9]+)?$/.test(t)) return Number(t);
  return t;
}
