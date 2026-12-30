// Tiny Markdown renderer for the docs tab: headings, paragraphs, lists,
// blockquotes, fenced code and pipe tables. Input is escaped first.

export function markdownToHtml(markdown) {
  const lines = String(markdown ?? '').split('\n');
  const out = [];
  let i = 0;

  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const inline = (s) =>
    esc(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

  const splitRow = (row) => {
    let trimmed = row.trim();
    if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
    if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
    const cells = [];
    let cur = '';
    for (let k = 0; k < trimmed.length; k++) {
      const ch = trimmed[k];
      if (ch === '\\' && trimmed[k + 1] === '|') {
        cur += '|';
        k++;
      } else if (ch === '|') {
        cells.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    cells.push(cur.trim());
    return cells;
  };

  while (i < lines.length) {
    const line = lines[i];

    if (/^\s*$/.test(line)) {
      i++;
      continue;
    }
    const heading = line.match(/^(#{1,6}) (.*)$/);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      i++;
      continue;
    }
    if (/^```/.test(line)) {
      const code = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) {
        code.push(lines[i]);
        i++;
      }
      i++;
      out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
      continue;
    }
    if (/^\|/.test(line)) {
      const rows = [];
      while (i < lines.length && /^\|/.test(lines[i])) {
        rows.push(lines[i]);
        i++;
      }
      const header = splitRow(rows[0]);
      const body = rows.slice(1).filter((r) => !/^\|\s*-/.test(r)).map(splitRow);
      out.push('<table>');
      out.push(`<thead><tr>${header.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead>`);
      out.push('<tbody>');
      for (const row of body) {
        out.push(`<tr>${row.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`);
      }
      out.push('</tbody></table>');
      continue;
    }
    if (/^> /.test(line)) {
      const parts = [];
      while (i < lines.length && /^> /.test(lines[i])) {
        parts.push(lines[i].replace(/^> ?/, ''));
        i++;
      }
      out.push(`<blockquote>${inline(parts.join(' '))}</blockquote>`);
      continue;
    }
    if (/^- /.test(line)) {
      const items = [];
      while (i < lines.length && /^- /.test(lines[i])) {
        items.push(lines[i].replace(/^- /, ''));
        i++;
      }
      out.push(`<ul>${items.map((it) => `<li>${inline(it)}</li>`).join('')}</ul>`);
      continue;
    }
    const para = [];
    while (i < lines.length && !/^\s*$/.test(lines[i]) && !/^(#{1,6} |\||> |- |```)/.test(lines[i])) {
      para.push(lines[i]);
      i++;
    }
    if (para.length > 0) out.push(`<p>${inline(para.join(' '))}</p>`);
    else i++;
  }
  return out.join('\n');
}
