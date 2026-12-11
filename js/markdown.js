// A small Markdown renderer. All text is escaped first, so notes can never add HTML or links.
const escape = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const inline = (s) => escape(s)
  .split(/(`[^`]+`)/)
  .map((part) => (/^`[^`]+`$/.test(part) ? `<code>${part.slice(1, -1)}</code>`
    : part.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, '$1<em>$2</em>')))
  .join('');

export function render(md) {
  const out = [];
  const open = []; // nested lists: {tag, indent}
  let para = [];
  let code = null;
  const endPara = () => { if (para.length) out.push(`<p dir="auto">${para.join('<br>')}</p>`); para = []; };
  const endLists = (indent = -1) => { while (open.length && open.at(-1).indent > indent) out.push(`</li></${open.pop().tag}>`); };

  for (const line of md.replace(/\r/g, '').split('\n')) {
    if (/^\s*```/.test(line)) {
      if (code) { out.push(`<pre><code>${escape(code.join('\n'))}</code></pre>`); code = null; } else { endPara(); endLists(); code = []; }
      continue;
    }
    if (code) { code.push(line); continue; }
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
