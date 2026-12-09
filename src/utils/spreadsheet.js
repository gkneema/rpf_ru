const zlib = require('node:zlib');
const { AppError } = require('./apiResponse');

const MAX_IMPORT_ROWS = 5000;
const MAX_XLSX_DECOMPRESSED_BYTES = 20 * 1024 * 1024;

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_m, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&amp;/g, '&');
}

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function normalizeHeaderKey(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * RFC-4180 compliant CSV parser handling BOM, quoted values, escaped quotes, and CRLF/LF.
 */
function parseCsvBuffer(buffer) {
  let text = buffer.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }

  const rawRows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(field);
      rawRows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rawRows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rawRows.push(row);
  }

  return rowsMatrixToObjects(rawRows);
}

function columnLettersToIndex(letters) {
  let idx = 0;
  for (let i = 0; i < letters.length; i += 1) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function indexToColumnLetters(index) {
  let n = index + 1;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

/**
 * Extracts files from a ZIP buffer via the End of Central Directory (with decompressed size cap).
 */
function extractZipEntries(zipBuffer) {
  const eocdSig = 0x06054b50;
  let eocdOffset = -1;
  const searchStart = Math.max(0, zipBuffer.length - 65557);
  for (let i = zipBuffer.length - 22; i >= searchStart; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === eocdSig) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new AppError(422, 'INVALID_XLSX', 'Invalid .xlsx archive: ZIP directory not found.');
  }

  const cdEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  const entries = new Map();
  let offset = cdOffset;
  let totalDecompressed = 0;

  for (let i = 0; i < cdEntries; i += 1) {
    if (offset + 46 > zipBuffer.length || zipBuffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new AppError(422, 'INVALID_XLSX', 'Corrupted .xlsx ZIP central directory.');
    }
    const method = zipBuffer.readUInt16LE(offset + 10);
    const compressedSize = zipBuffer.readUInt32LE(offset + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(offset + 24);
    const nameLen = zipBuffer.readUInt16LE(offset + 28);
    const extraLen = zipBuffer.readUInt16LE(offset + 30);
    const commentLen = zipBuffer.readUInt16LE(offset + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(offset + 42);
    const name = zipBuffer.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');

    offset += 46 + nameLen + extraLen + commentLen;

    if (!name.endsWith('.xml') && !name.endsWith('.rels')) continue;

    totalDecompressed += uncompressedSize;
    if (totalDecompressed > MAX_XLSX_DECOMPRESSED_BYTES) {
      throw new AppError(422, 'XLSX_TOO_LARGE', 'Decompressed .xlsx content exceeds safety limit.');
    }

    if (localHeaderOffset + 30 > zipBuffer.length || zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new AppError(422, 'INVALID_XLSX', 'Corrupted .xlsx local file entry.');
    }
    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compressedData = zipBuffer.subarray(dataStart, dataStart + compressedSize);

    let data;
    if (method === 0) {
      data = compressedData;
    } else if (method === 8) {
      data = zlib.inflateRawSync(compressedData, { maxOutputLength: MAX_XLSX_DECOMPRESSED_BYTES });
    } else {
      throw new AppError(422, 'INVALID_XLSX', `Unsupported .xlsx compression method (${method}).`);
    }
    entries.set(name, data.toString('utf8'));
  }

  return entries;
}

function parseSharedStrings(xml) {
  if (!xml) return [];
  const strings = [];
  for (const siMatch of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
    const inner = siMatch[1];
    let text = '';
    for (const tMatch of inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) {
      text += decodeXmlEntities(tMatch[1]);
    }
    strings.push(text);
  }
  return strings;
}

function resolveFirstWorksheetXml(entries) {
  const workbookXml = entries.get('xl/workbook.xml') || '';
  const relsXml = entries.get('xl/_rels/workbook.xml.rels') || '';

  const sheetMatch = workbookXml.match(/<sheet\b[^>]*r:id="([^"]+)"/i);
  if (sheetMatch && relsXml) {
    const relId = sheetMatch[1];
    const relRegex = new RegExp(`<Relationship\\b[^>]*Id="${relId}"[^>]*Target="([^"]+)"`, 'i');
    const relMatch = relsXml.match(relRegex);
    if (relMatch) {
      const target = relMatch[1].replace(/^\/+/, '');
      const fullPath = target.startsWith('xl/') ? target : `xl/${target}`;
      if (entries.has(fullPath)) return entries.get(fullPath);
    }
  }

  if (entries.has('xl/worksheets/sheet1.xml')) {
    return entries.get('xl/worksheets/sheet1.xml');
  }
  for (const [name, content] of entries.entries()) {
    if (name.startsWith('xl/worksheets/') && name.endsWith('.xml')) {
      return content;
    }
  }
  throw new AppError(422, 'INVALID_XLSX', 'No worksheet found inside .xlsx workbook.');
}

function parseXlsxBuffer(buffer) {
  const entries = extractZipEntries(buffer);
  const sharedStrings = parseSharedStrings(entries.get('xl/sharedStrings.xml'));
  const sheetXml = resolveFirstWorksheetXml(entries);

  const rawRows = [];
  for (const rowMatch of sheetXml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const rowContent = rowMatch[1];
    const rowCells = [];
    let autoCol = 0;

    for (const cellMatch of rowContent.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
      const attrs = cellMatch[1];
      const body = cellMatch[2];
      const refMatch = attrs.match(/\br="([A-Z]+)\d+"/i);
      const colIdx = refMatch ? columnLettersToIndex(refMatch[1].toUpperCase()) : autoCol;
      autoCol = colIdx + 1;

      const typeMatch = attrs.match(/\bt="([^"]+)"/i);
      const cellType = typeMatch ? typeMatch[1] : '';

      let val = '';
      if (cellType === 'inlineStr') {
        const texts = [];
        for (const tMatch of body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) {
          texts.push(decodeXmlEntities(tMatch[1]));
        }
        val = texts.join('');
      } else {
        const vMatch = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
        const rawV = vMatch ? decodeXmlEntities(vMatch[1]) : '';
        if (cellType === 's') {
          const sIdx = Number.parseInt(rawV, 10);
          val = Number.isInteger(sIdx) && sharedStrings[sIdx] !== undefined ? sharedStrings[sIdx] : '';
        } else if (cellType === 'b') {
          val = rawV === '1' ? 'true' : 'false';
        } else {
          val = rawV;
        }
      }
      rowCells[colIdx] = val;
    }

    for (let i = 0; i < rowCells.length; i += 1) {
      if (rowCells[i] === undefined) rowCells[i] = '';
    }
    rawRows.push(rowCells);
  }

  return rowsMatrixToObjects(rawRows);
}

function rowsMatrixToObjects(rawRows) {
  const nonEmptyRows = rawRows.filter((r) => r.some((cell) => String(cell ?? '').trim() !== ''));
  if (nonEmptyRows.length === 0) {
    throw new AppError(422, 'EMPTY_FILE', 'Uploaded spreadsheet contains no data rows.');
  }

  const rawHeaders = nonEmptyRows[0].map((h) => normalizeHeaderKey(h));
  if (rawHeaders.every((h) => !h)) {
    throw new AppError(422, 'MISSING_HEADERS', 'First row of spreadsheet must contain column headers.');
  }

  const dataRows = nonEmptyRows.slice(1);
  if (dataRows.length === 0) {
    throw new AppError(422, 'NO_DATA_ROWS', 'Uploaded spreadsheet contains headers only and no data rows.');
  }
  if (dataRows.length > MAX_IMPORT_ROWS) {
    throw new AppError(422, 'ROW_LIMIT_EXCEEDED', `Maximum ${MAX_IMPORT_ROWS} rows per import upload.`);
  }

  const objects = dataRows.map((cells, idx) => {
    const record = {};
    for (let c = 0; c < rawHeaders.length; c += 1) {
      const key = rawHeaders[c];
      if (!key) continue;
      record[key] = cells[c] !== undefined ? String(cells[c]).trim() : '';
    }
    return {
      rowNumber: idx + 2, // 1-based spreadsheet row (row 1 = header)
      values: record
    };
  });

  return { headers: rawHeaders.filter(Boolean), rows: objects };
}

function parseSpreadsheetUpload(file) {
  if (!file || !file.buffer) {
    throw new AppError(422, 'FILE_REQUIRED', 'No spreadsheet file uploaded.');
  }
  if (file.extension === '.xlsx') {
    return parseXlsxBuffer(file.buffer);
  }
  if (file.extension === '.csv') {
    return parseCsvBuffer(file.buffer);
  }
  throw new AppError(422, 'UNSUPPORTED_FILE_TYPE', 'Only .csv and .xlsx files are supported.');
}

/**
 * Neutralizes spreadsheet formula injection (CWE-1236) in exported cells.
 * Leaves plain negative numbers intact while prefixing leading =, +, @, tab, CR, or formula-like -.
 */
function sanitizeExportCell(value) {
  const str = String(value ?? '');
  if (!str) return '';
  if (/^[=+@\t\r]/.test(str) || (/^-/.test(str) && !/^-\d+(\.\d+)?$/.test(str))) {
    return `'${str}`;
  }
  return str;
}

function escapeCsvCell(value, { sanitize = false } = {}) {
  const str = sanitize ? sanitizeExportCell(value) : String(value ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function buildCsvBuffer(headers, rows, { sanitize = false } = {}) {
  const lines = [headers.map((h) => escapeCsvCell(h, { sanitize })).join(',')];
  for (const row of rows) {
    lines.push(headers.map((h) => escapeCsvCell(row[h] ?? '', { sanitize })).join(','));
  }
  return Buffer.from(`${lines.join('\r\n')}\r\n`, 'utf8');
}

// CRC-32 table for ZIP archive creation (minimal .xlsx export)
const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[n] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(fileEntries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of fileEntries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const compressedBuf = zlib.deflateRawSync(rawBuf);
    const checksum = crc32(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressedBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressedBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressedBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressedBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(fileEntries.length, 8);
  eocd.writeUInt16LE(fileEntries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function sanitizeSheetName(name, fallback = 'Sheet1') {
  const cleaned = String(name || fallback)
    .replace(/[\\/*?:[\]]/g, ' ')
    .trim()
    .slice(0, 31);
  return cleaned || fallback;
}

function buildWorksheetXml(headers, rows, { sanitize = false } = {}) {
  const allRows = [
    headers,
    ...rows.map((r) =>
      headers.map((h) => (sanitize ? sanitizeExportCell(r[h] ?? '') : String(r[h] ?? '')))
    )
  ];
  const xmlRows = allRows
    .map((cells, rIdx) => {
      const rowNum = rIdx + 1;
      const xmlCells = cells
        .map((val, cIdx) => {
          const ref = `${indexToColumnLetters(cIdx)}${rowNum}`;
          return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(val)}</t></is></c>`;
        })
        .join('');
      return `<row r="${rowNum}">${xmlCells}</row>`;
    })
    .join('');

  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<sheetData>${xmlRows}</sheetData></worksheet>`
  );
}

function buildMultiSheetXlsxBuffer(sheets, { sanitize = true } = {}) {
  const safeSheets = Array.isArray(sheets) && sheets.length > 0 ? sheets : [{ name: 'Data', headers: ['empty'], rows: [] }];
  const sheetXmlTags = [];
  const relTags = [];
  const overrideTags = [
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
  ];
  const zipEntries = [];

  safeSheets.forEach((sheet, idx) => {
    const sheetId = idx + 1;
    const relId = `rId${sheetId}`;
    const sheetName = sanitizeSheetName(sheet.name, `Sheet${sheetId}`);
    sheetXmlTags.push(`<sheet name="${escapeXml(sheetName)}" sheetId="${sheetId}" r:id="${relId}"/>`);
    relTags.push(
      `<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${sheetId}.xml"/>`
    );
    overrideTags.push(
      `<Override PartName="/xl/worksheets/sheet${sheetId}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
    );
    zipEntries.push({
      name: `xl/worksheets/sheet${sheetId}.xml`,
      data: buildWorksheetXml(sheet.headers || [], sheet.rows || [], { sanitize })
    });
  });

  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets>${sheetXmlTags.join('')}</sheets></workbook>`;

  const workbookRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    `${relTags.join('')}</Relationships>`;

  const rootRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';

  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    `${overrideTags.join('')}</Types>`;

  return buildZipBuffer([
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRelsXml },
    ...zipEntries
  ]);
}

function buildXlsxBuffer(headers, rows, sheetName = 'Import', { sanitize = false } = {}) {
  return buildMultiSheetXlsxBuffer([{ name: sheetName, headers, rows }], { sanitize });
}

module.exports = {
  MAX_IMPORT_ROWS,
  parseCsvBuffer,
  parseXlsxBuffer,
  parseSpreadsheetUpload,
  sanitizeExportCell,
  buildCsvBuffer,
  buildXlsxBuffer,
  buildMultiSheetXlsxBuffer
};
