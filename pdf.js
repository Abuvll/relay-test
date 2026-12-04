// PDF text for the providers that answer with a PDF (CBE legacy, CBE Birr, M-Pesa, Zemen, Ahadu...).
// Needs the optional "unpdf" package. Without it, the PDF providers still report reachability,
// status, size and (on request) the PDF itself, and say so: nothing here is faked.
const MAX_ITEMS = 5000;
const ROW_TOLERANCE = 3; // PDF points: items this close vertically share a row

export function isPdf(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 5 && buf.toString('latin1', 0, 5).includes('%PDF');
}

// Group positioned text into visual rows: top to bottom, left to right, a space where there is a gap.
export function rowsFromItems(items) {
  const sorted = items.slice(0, MAX_ITEMS).sort((a, b) => b.y - a.y || a.x - b.x);
  const rows = [];
  for (const it of sorted) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(row.y - it.y) <= ROW_TOLERANCE) row.items.push(it);
    else rows.push({ y: it.y, items: [it] });
  }
  return rows
    .map(({ items: its }) => {
      its.sort((a, b) => a.x - b.x);
      let line = '';
      let end = null;
      for (const it of its) {
        const gap = end === null ? 0 : it.x - end;
        line += (line && gap > 0.5 ? ' ' : '') + it.str;
        end = it.x + (it.w || 0);
      }
      return line.replace(/[ \t]+/g, ' ').trim();
    })
    .filter(Boolean)
    .join('\n');
}

export async function extractPdf(buf) {
  let mod;
  try {
    mod = await import('unpdf');
  } catch {
    return { available: false, reason: 'unpdf_not_installed' };
  }
  try {
    const pdf = await mod.getDocumentProxy(new Uint8Array(buf));
    const pages = pdf.numPages;
    const { text } = await mod.extractText(pdf, { mergePages: true });
    let rows = '';
    for (let n = 1; n <= Math.min(pages, 4); n++) {
      const page = await pdf.getPage(n);
      const tc = await page.getTextContent();
      const items = tc.items
        .filter((i) => typeof i.str === 'string' && i.str.trim())
        .map((i) => ({ str: i.str, x: i.transform[4], y: i.transform[5], w: i.width || 0 }));
      rows += rowsFromItems(items) + '\n';
    }
    return { available: true, pages, text: text || '', rows: rows.trim() };
  } catch (err) {
    return { available: false, reason: 'pdf_read_failed', detail: String(err?.message || err).slice(0, 120) };
  }
}
