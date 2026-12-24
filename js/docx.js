// Turns notes (Markdown) into a Word file (.docx) without any outside library.
// A .docx is a zip of a few XML files; the zip here stores them without compression.

import { tableAt } from './markdown.js';

const xml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
const RTL = /[֐-ࣿיִ-﷿ﹰ-ﻼ]/;

// **bold**, *italic* and `code` become separate runs.
function runs(text) {
  const out = [];
  for (const part of text.split(/(`[^`]+`)/)) {
    if (!part) continue;
    if (/^`[^`]+`$/.test(part)) { out.push({ text: part.slice(1, -1), code: true }); continue; }
    for (const bit of part.split(/(\*\*[^*]+?\*\*)/)) {
      if (!bit) continue;
      if (/^\*\*[^*]+\*\*$/.test(bit)) { out.push({ text: bit.slice(2, -2), bold: true }); continue; }
      for (const piece of bit.split(/((?:^|(?<=[^*\w]))\*[^*\s][^*]*?\*(?!\w))/)) {
        if (!piece) continue;
        if (/^\*[^*\s][^*]*\*$/.test(piece)) out.push({ text: piece.slice(1, -1), italic: true });
        else out.push({ text: piece });
      }
    }
  }
  return out.map((r) => {
    const props = `${r.bold ? '<w:b/><w:bCs/>' : ''}${r.italic ? '<w:i/><w:iCs/>' : ''}${r.code ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>' : ''}${RTL.test(r.text) ? '<w:rtl/>' : ''}`;
    return `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ''}<w:t xml:space="preserve">${xml(r.text)}</w:t></w:r>`;
  }).join('');
}

const paragraph = (text, { style, indent = 0, prefix = '' } = {}) => {
  const props = `${style ? `<w:pStyle w:val="${style}"/>` : ''}${RTL.test(text) ? '<w:bidi/>' : ''}${indent ? `<w:ind w:left="${360 + indent * 360}" w:hanging="360"/>` : ''}`;
  return `<w:p>${props ? `<w:pPr>${props}</w:pPr>` : ''}${prefix ? runs(prefix) : ''}${runs(text)}</w:p>`;
};

function body(md) {
  const out = [];
  let code = null;
  const lines = md.replace(/\r/g, '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) { code = code ? null : []; continue; }
    if (code) { out.push(`<w:p><w:pPr><w:pStyle w:val="Code"/></w:pPr><w:r><w:t xml:space="preserve">${xml(line)}</w:t></w:r></w:p>`); continue; }
    const table = tableAt(lines, i);
    if (table) {
      const width = Math.floor(9638 / table.rows[0].length);
      const line1 = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="B9C8EE"/>`).join('');
      out.push(`<w:tbl><w:tblPr><w:tblW w:w="${width * table.rows[0].length}" w:type="dxa"/><w:tblBorders>${line1}</w:tblBorders></w:tblPr><w:tblGrid>${table.rows[0].map(() => `<w:gridCol w:w="${width}"/>`).join('')}</w:tblGrid>${table.rows.map((r, k) =>
        `<w:tr>${r.map((c) => `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/></w:tcPr>${paragraph(k || !c || c.includes('*') ? c : `**${c}**`)}</w:tc>`).join('')}</w:tr>`).join('')}</w:tbl><w:p/>`);
      i = table.end - 1;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push('<w:p/>'); continue; }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (heading) out.push(paragraph(heading[2], { style: heading[1].length === 1 ? 'Title' : `Heading${Math.min(heading[1].length - 1, 3)}` }));
    else if (item) {
      const level = 1 + Math.floor(item[1].replace(/\t/g, '    ').length / 2);
      const task = /^\[([ xX])\]\s+(.*)$/.exec(item[3]);
      const mark = task ? (task[1] === ' ' ? '☐ ' : '☑ ') : /\d/.test(item[2]) ? `${item[2]} ` : '• ';
      out.push(paragraph(task ? task[2] : item[3], { indent: level, prefix: mark }));
    } else if (line.trim()) out.push(paragraph(line.trim()));
  }
  return out.join('');
}

const FONTS = '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Nirmala UI"/>';
const style = (id, name, size, extra = '') => `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="80"/></w:pPr><w:rPr><w:b/><w:bCs/>${extra}<w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr></w:style>`;

const FILES = (md, title) => ({
  '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>',
  '_rels/.rels': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>',
  'docProps/core.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${xml(title)}</dc:title><dc:creator>NoteSaathi</dc:creator></cp:coreProperties>`,
  'word/_rels/document.xml.rels': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
  'word/styles.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr>${FONTS}<w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="100" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${style('Title', 'Title', 36, '<w:color w:val="1C3F94"/>')}${style('Heading1', 'heading 1', 30, '<w:color w:val="1C3F94"/>')}${style('Heading2', 'heading 2', 26)}${style('Heading3', 'heading 3', 23)}<w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="0"/></w:pPr><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:sz w:val="20"/></w:rPr></w:style></w:styles>`,
  'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body(md)}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`,
});

// ---- a minimal zip writer (files stored, not compressed) ----
const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (bytes) => {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

function zip(files) {
  const enc = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = enc.encode(text);
    const path = enc.encode(name);
    const crc = crc32(data);
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true); head.setUint16(4, 20, true); head.setUint16(6, 0x0800, true);
    head.setUint32(14, crc, true); head.setUint32(18, data.length, true); head.setUint32(22, data.length, true);
    head.setUint16(26, path.length, true);
    const dir = new DataView(new ArrayBuffer(46));
    dir.setUint32(0, 0x02014b50, true); dir.setUint16(4, 20, true); dir.setUint16(6, 20, true); dir.setUint16(8, 0x0800, true);
    dir.setUint32(16, crc, true); dir.setUint32(20, data.length, true); dir.setUint32(24, data.length, true);
    dir.setUint16(28, path.length, true); dir.setUint32(42, offset, true);
    parts.push(head, path, data);
    central.push(dir, path);
    offset += 30 + path.length + data.length;
  }
  const size = central.reduce((n, p) => n + p.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, central.length / 2, true); end.setUint16(10, central.length / 2, true);
  end.setUint32(12, size, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
}

export const toDocx = (md, title = 'Notes') => zip(FILES(md, title));
