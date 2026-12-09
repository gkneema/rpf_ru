/**
 * Zero-dependency PDF 1.4 report generator for Grant M&E dashboards and registers.
 * Uses built-in Type1 Helvetica & Helvetica-Bold fonts with automatic multi-page
 * pagination, header banner, metadata block, tabular sections, and page footers.
 */

const PAGE_WIDTH = 595.28; // A4 portrait width (pt)
const PAGE_HEIGHT = 841.89; // A4 portrait height (pt)
const MARGIN_X = 36;
const MARGIN_TOP = 42;
const MARGIN_BOTTOM = 44;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_X * 2;

function toPdfSafeAscii(input) {
  return String(input ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2022|\u00B7/g, '|')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapePdfString(str) {
  return toPdfSafeAscii(str)
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function truncateText(text, maxChars) {
  const clean = toPdfSafeAscii(text);
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 3) return clean.slice(0, Math.max(0, maxChars));
  return `${clean.slice(0, maxChars - 3)}...`;
}

function wrapText(text, maxChars) {
  const clean = toPdfSafeAscii(text);
  if (!clean) return [''];
  const words = clean.split(' ');
  const lines = [];
  let current = '';
  for (const word of words) {
    if (!current) {
      current = word.length > maxChars ? word.slice(0, maxChars) : word;
    } else if (current.length + 1 + word.length <= maxChars) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      current = word.length > maxChars ? word.slice(0, maxChars) : word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

/**
 * Builds a valid multi-page PDF 1.4 Buffer.
 * @param {object} options
 * @param {string} options.title
 * @param {string} [options.subtitle]
 * @param {Array<{label:string, value:string}>} [options.metadata]
 * @param {Array<{heading:string, columns:Array<{key:string,label:string,width:number}>, rows:Array<object>}>} options.sections
 * @param {string} [options.footerNote]
 * @returns {Buffer}
 */
function buildReportPdfBuffer({
  title = 'Grant M&E Export',
  subtitle = '',
  metadata = [],
  sections = [],
  footerNote = 'RU RPF Grant Implementation Management, Monitoring & Evaluation System'
}) {
  const pages = [];
  let ops = [];
  let cursorY = PAGE_HEIGHT - MARGIN_TOP;

  function startNewPage() {
    if (ops.length > 0) {
      pages.push(ops);
    }
    ops = [];
    cursorY = PAGE_HEIGHT - MARGIN_TOP;
  }

  function ensureSpace(neededPt) {
    if (cursorY - neededPt < MARGIN_BOTTOM) {
      startNewPage();
    }
  }

  function drawRect(x, yTop, width, height, fillRgb) {
    const yBottom = yTop - height;
    ops.push(
      `q ${fillRgb} rg ${x.toFixed(2)} ${yBottom.toFixed(2)} ${width.toFixed(2)} ${height.toFixed(2)} re f Q`
    );
  }

  function drawLine(x1, y1, x2, y2, strokeRgb = '0.82 0.85 0.89', width = 0.6) {
    ops.push(
      `q ${strokeRgb} RG ${width} w ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S Q`
    );
  }

  function drawText(text, x, y, { font = 'F1', size = 9, rgb = '0.12 0.16 0.22' } = {}) {
    ops.push(
      `BT ${rgb} rg /${font} ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td (${escapePdfString(text)}) Tj ET`
    );
  }

  // Title banner on Page 1
  const bannerHeight = subtitle ? 54 : 38;
  drawRect(MARGIN_X, cursorY, CONTENT_WIDTH, bannerHeight, '0.09 0.23 0.36');
  drawText(truncateText(title, 74), MARGIN_X + 12, cursorY - 21, {
    font: 'F2',
    size: 14,
    rgb: '1 1 1'
  });
  if (subtitle) {
    drawText(truncateText(subtitle, 96), MARGIN_X + 12, cursorY - 39, {
      font: 'F1',
      size: 9.5,
      rgb: '0.86 0.91 0.96'
    });
  }
  cursorY -= bannerHeight + 12;

  // Metadata lines
  if (Array.isArray(metadata) && metadata.length > 0) {
    for (const item of metadata) {
      const wrapped = wrapText(`${item.label}: ${item.value}`, 96);
      ensureSpace(wrapped.length * 13 + 4);
      for (const line of wrapped) {
        drawText(line, MARGIN_X, cursorY - 10, { font: 'F1', size: 8.5, rgb: '0.28 0.34 0.42' });
        cursorY -= 12;
      }
    }
    cursorY -= 6;
    drawLine(MARGIN_X, cursorY, MARGIN_X + CONTENT_WIDTH, cursorY);
    cursorY -= 14;
  }

  // Tabular sections
  for (const section of sections) {
    const columns = section.columns || [];
    const rows = section.rows || [];
    const totalWeight = columns.reduce((acc, c) => acc + (Number(c.width) || 1), 0) || 1;
    const colWidths = columns.map((c) => ((Number(c.width) || 1) / totalWeight) * CONTENT_WIDTH);

    function drawTableHeader() {
      const headerHeight = 20;
      drawRect(MARGIN_X, cursorY, CONTENT_WIDTH, headerHeight, '0.92 0.95 0.98');
      let colX = MARGIN_X;
      for (let i = 0; i < columns.length; i += 1) {
        const maxChars = Math.max(4, Math.floor((colWidths[i] - 8) / 4.6));
        drawText(truncateText(columns[i].label, maxChars), colX + 4, cursorY - 13, {
          font: 'F2',
          size: 8,
          rgb: '0.1 0.2 0.32'
        });
        colX += colWidths[i];
      }
      drawLine(MARGIN_X, cursorY - headerHeight, MARGIN_X + CONTENT_WIDTH, cursorY - headerHeight, '0.70 0.76 0.84', 0.8);
      cursorY -= headerHeight;
    }

    ensureSpace(48);
    if (section.heading) {
      drawText(truncateText(section.heading, 82), MARGIN_X, cursorY - 12, {
        font: 'F2',
        size: 11,
        rgb: '0.09 0.23 0.36'
      });
      cursorY -= 18;
    }

    drawTableHeader();

    if (rows.length === 0) {
      ensureSpace(18);
      drawText('No records matched the selected filters.', MARGIN_X + 4, cursorY - 12, {
        font: 'F1',
        size: 8.5,
        rgb: '0.45 0.50 0.56'
      });
      cursorY -= 20;
    } else {
      const rowHeight = 16;
      for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
        if (cursorY - rowHeight < MARGIN_BOTTOM) {
          startNewPage();
          if (section.heading) {
            drawText(`${truncateText(section.heading, 72)} (cont.)`, MARGIN_X, cursorY - 12, {
              font: 'F2',
              size: 10,
              rgb: '0.09 0.23 0.36'
            });
            cursorY -= 16;
          }
          drawTableHeader();
        }
        if (rIdx % 2 === 1) {
          drawRect(MARGIN_X, cursorY, CONTENT_WIDTH, rowHeight, '0.97 0.98 0.99');
        }
        let colX = MARGIN_X;
        for (let i = 0; i < columns.length; i += 1) {
          const rawVal = rows[rIdx][columns[i].key];
          const maxChars = Math.max(4, Math.floor((colWidths[i] - 8) / 4.4));
          drawText(truncateText(rawVal ?? '', maxChars), colX + 4, cursorY - 11, {
            font: 'F1',
            size: 7.8,
            rgb: '0.15 0.19 0.25'
          });
          colX += colWidths[i];
        }
        drawLine(MARGIN_X, cursorY - rowHeight, MARGIN_X + CONTENT_WIDTH, cursorY - rowHeight, '0.90 0.92 0.95', 0.4);
        cursorY -= rowHeight;
      }
    }

    cursorY -= 14;
  }

  if (ops.length > 0 || pages.length === 0) {
    pages.push(ops);
  }

  // Add footer with page numbers to every page
  const totalPages = pages.length;
  for (let p = 0; p < totalPages; p += 1) {
    const pageOps = pages[p];
    const footerY = 22;
    pageOps.push(
      `q 0.82 0.85 0.89 RG 0.5 w ${MARGIN_X.toFixed(2)} ${(footerY + 11).toFixed(2)} m ${(MARGIN_X + CONTENT_WIDTH).toFixed(2)} ${(footerY + 11).toFixed(2)} l S Q`
    );
    pageOps.push(
      `BT 0.45 0.50 0.56 rg /F1 7.5 Tf ${MARGIN_X.toFixed(2)} ${footerY.toFixed(2)} Td (${escapePdfString(truncateText(footerNote, 82))}) Tj ET`
    );
    const pageLabel = `Page ${p + 1} of ${totalPages}`;
    pageOps.push(
      `BT 0.45 0.50 0.56 rg /F1 7.5 Tf ${(PAGE_WIDTH - MARGIN_X - 58).toFixed(2)} ${footerY.toFixed(2)} Td (${escapePdfString(pageLabel)}) Tj ET`
    );
  }

  // Assemble PDF objects:
  // 1: Catalog, 2: Pages, 3: Font F1 (Helvetica), 4: Font F2 (Helvetica-Bold),
  // 5..: alternating Page & Content stream objects
  const objects = [];
  const pageObjNums = [];
  const firstPageObj = 5;

  for (let i = 0; i < totalPages; i += 1) {
    const pageObjNum = firstPageObj + i * 2;
    pageObjNums.push(pageObjNum);
  }

  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(`<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${totalPages} >>`);
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');

  for (let i = 0; i < totalPages; i += 1) {
    const pageObjNum = firstPageObj + i * 2;
    const contentObjNum = pageObjNum + 1;
    const stream = pages[i].join('\n');
    const streamLen = Buffer.byteLength(stream, 'latin1');
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH.toFixed(2)} ${PAGE_HEIGHT.toFixed(2)}] ` +
        `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentObjNum} 0 R >>`
    );
    objects.push(`<< /Length ${streamLen} >>\nstream\n${stream}\nendstream`);
  }

  const chunks = ['%PDF-1.4\n%\xE2\xE3\xCF\xD3\n'];
  let byteOffset = Buffer.byteLength(chunks[0], 'latin1');
  const xrefOffsets = [0];

  for (let i = 0; i < objects.length; i += 1) {
    xrefOffsets.push(byteOffset);
    const objStr = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    chunks.push(objStr);
    byteOffset += Buffer.byteLength(objStr, 'latin1');
  }

  const xrefStart = byteOffset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    xref += `${String(xrefOffsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  const trailer =
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n` +
    `startxref\n${xrefStart}\n%%EOF\n`;

  chunks.push(xref, trailer);
  return Buffer.from(chunks.join(''), 'latin1');
}

module.exports = {
  buildReportPdfBuffer,
  toPdfSafeAscii
};
