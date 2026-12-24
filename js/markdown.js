// A small Markdown renderer. All text is escaped first, so notes can never add HTML or links.
const escape = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const inline = (s) => escape(s)
  .split(/(`[^`]+`)/)
  .map((part) => (/^`[^`]+`$/.test(part) ? `<code>${part.slice(1, -1)}</code>`
    : part.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, '$1<em>$2</em>')))
  .join('');

// A table is a line with | followed by a line of dashes. Returns its rows of cells, or null.
export function tableAt(lines, i) {
  if (!lines[i].includes('|') || !/^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1] || '') || !lines[i + 1].includes('|')) return null;
  const cells = (line) => line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
  const head = cells(lines[i]);
  const rows = [head];
  let end = i + 2;
  for (; end < lines.length && lines[end].includes('|'); end++) { const row = cells(lines[end]); rows.push(head.map((_, k) => row[k] || '')); }
  return { rows, end };
}

export function render(md) {
  const out = [];
  const open = []; // nested lists: {tag, indent}
  let para = [];
  let code = null;
  const endPara = () => { if (para.length) out.push(`<p dir="auto">${para.join('<br>')}</p>`); para = []; };
  const endLists = (indent = -1) => { while (open.length && open.at(-1).indent > indent) out.push(`</li></${open.pop().tag}>`); };

  const lines = md.replace(/\r/g, '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      if (code) { out.push(`<pre><code>${escape(code.join('\n'))}</code></pre>`); code = null; } else { endPara(); endLists(); code = []; }
      continue;
    }
    if (code) { code.push(line); continue; }
    const table = tableAt(lines, i);
    if (table) {
      endPara(); endLists();
      const row = (cells, tag) => `<tr>${cells.map((c) => `<${tag} dir="auto">${inline(c)}</${tag}>`).join('')}</tr>`;
      out.push(`<div class="table"><table><thead>${row(table.rows[0], 'th')}</thead><tbody>${table.rows.slice(1).map((r) => row(r, 'td')).join('')}</tbody></table></div>`);
      i = table.end - 1;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { endPara(); endLists(); out.push('<hr>'); continue; }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (heading) {
      endPara(); endLists();
      const level = Math.min(heading[1].length, 4);
      out.push(`<h${level} dir="auto">${inline(heading[2])}</h${level}>`);
    } else if (item) {
      endPara();
      const indent = item[1].replace(/\t/g, '    ').length;
      const tag = /\d/.test(item[2]) ? 'ol' : 'ul';
      endLists(indent);
      let top = open.at(-1);
      if (top && top.indent === indent && top.tag !== tag) { endLists(indent - 1); top = open.at(-1); }
      if (top && top.indent === indent) out.push('</li>');
      else { out.push(tag === 'ol' ? `<ol start="${parseInt(item[2], 10)}">` : '<ul>'); open.push({ tag, indent }); }
      const task = /^\[([ xX])\]\s+(.*)$/.exec(item[3]);
      out.push(task ? `<li dir="auto" class="task${task[1] === ' ' ? '' : ' done'}">${inline(task[2])}` : `<li dir="auto">${inline(item[3])}`);
    } else if (!line.trim()) endPara();
    else if (open.length && /^\s+/.test(line)) out.push(`<br>${inline(line.trim())}`);
    else { endLists(); para.push(inline(line.trim())); }
  }
  if (code) out.push(`<pre><code>${escape(code.join('\n'))}</code></pre>`);
  endPara(); endLists();
  return out.join('');
}
