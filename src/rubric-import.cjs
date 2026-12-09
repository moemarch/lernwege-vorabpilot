'use strict';

const { createHash } = require('node:crypto');
const { inflateRawSync } = require('node:zlib');

const LIMITS = Object.freeze({
  fileBytes: 5 * 1024 * 1024,
  archiveBytes: 24 * 1024 * 1024,
  archiveEntries: 256,
  sheets: 24,
  rows: 512,
  columns: 64,
  headerRows: 30,
  competencies: 20,
});

const SHEET_PREFERENCE = ['raster', 'kompetenzraster', 'kompetenzen'];
const CONTEXT_SHEETS = new Set(['kontext', 'metadaten']);
const COMPETENCY_HEADINGS = new Set(['kompetenzbereich', 'kompetenzbereiche', 'kompetenz', 'teilkompetenz', 'kompetenzfeld', 'bereich']);
const CRITERIA_HEADINGS = new Set(['nachweiskriterien', 'indikatoren', 'kriterien', 'nachweise', 'nachweis', 'beobachtungskriterien']);
const LEVEL_FIELDS = ['stage1', 'stage2', 'stage3', 'stage4'];
const FIELD_NAMES = {
  name: 'Kompetenzbereich', stage1: 'Stufe 1', stage2: 'Stufe 2', stage3: 'Stufe 3', stage4: 'Stufe 4', indicators: 'Nachweiskriterien',
};
const META_FIELDS = {
  title: { max: 160, labels: ['thema', 'titel', 'rastertitel'] },
  program: { max: 160, labels: ['bildungsgang'] },
  grade: { max: 70, labels: ['jahrgangsstufe', 'jahrgang', 'klasse'] },
  subject: { max: 160, labels: ['fach', 'lernfeld'] },
  qualification: { max: 160, labels: ['abschlussziel', 'abschluss'] },
  dqr: { max: 1, labels: ['dqrdesabschlusses', 'dqr', 'dqrniveau'] },
  aim: { max: 1200, labels: ['zielkompetenz', 'lernziel'] },
  sourceTitle: { max: 250, labels: ['bildungsplan', 'quelle', 'quellentitel'] },
  sourceUrl: { max: 1200, labels: ['quellenlink', 'bildungsplanlink', 'quellenurl'] },
  sourceExcerpt: { max: 3500, labels: ['bildungsplanauszug', 'quellenauszug'] },
};
const META_BY_LABEL = new Map(Object.entries(META_FIELDS).flatMap(([field, { labels }]) => labels.map(label => [label, field])));

function cleanText(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n').normalize('NFC').trim();
}

function headingKey(value) {
  return cleanText(value).toLowerCase().replace(/[\s._:/\-–—]/g, '');
}

function issue(code, message, location = {}) {
  return { code, message, ...location };
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 24);
}

function fileBytes(data) {
  if (data instanceof Uint8Array) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return null;
}

function checkArchive(bytes) {
  // XLSX is ZIP. Check compressed and expanded sizes before the spreadsheet parser sees the archive.
  const invalid = () => { throw new Error('Die Excel-Datei ist beschädigt oder verwendet ein nicht unterstütztes ZIP-Format.'); };
  const tooLarge = () => { throw new Error('Die Excel-Datei enthält zu viele oder zu große interne Dateien.'); };
  if (bytes.length < 22 || bytes.readUInt32LE(0) !== 0x04034b50) invalid();
  let end = bytes.length - 22;
  const minimumEnd = Math.max(0, end - 65535);
  for (; end >= minimumEnd; end--) {
    if (bytes.readUInt32LE(end) === 0x06054b50 && end + 22 + bytes.readUInt16LE(end + 20) === bytes.length) break;
  }
  if (end < minimumEnd || bytes.readUInt32LE(end + 4) !== 0) invalid();
  const count = bytes.readUInt16LE(end + 10);
  const directory = bytes.readUInt32LE(end + 16);
  if (count === 0 || bytes.readUInt16LE(end + 8) !== count || directory + bytes.readUInt32LE(end + 12) !== end) invalid();
  if (count > LIMITS.archiveEntries) tooLarge();

  let offset = directory;
  let total = 0;
  let workbookPresent = false;
  const ranges = [];
  for (let entry = 0; entry < count; entry++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) invalid();
    const flags = bytes.readUInt16LE(offset + 8);
    const method = bytes.readUInt16LE(offset + 10);
    const packed = bytes.readUInt32LE(offset + 20);
    const expanded = bytes.readUInt32LE(offset + 24);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const local = bytes.readUInt32LE(offset + 42);
    const next = offset + 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
    if (next > end || (flags & 1) !== 0 || ![0, 8].includes(method) || local + 30 > directory || bytes.readUInt32LE(local) !== 0x04034b50) invalid();
    total += expanded;
    if (total > LIMITS.archiveBytes) tooLarge();

    if (bytes.readUInt16LE(local + 6) !== flags || bytes.readUInt16LE(local + 8) !== method || bytes.readUInt16LE(local + 26) !== nameLength) invalid();
    const headerBytes = bytes.readUInt16LE(local + 28) + 30 + nameLength;
    const start = local + headerBytes;
    const stop = start + packed;
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength);
    if (stop > directory || !name.equals(bytes.subarray(local + 30, local + 30 + nameLength))) invalid();
    if (!(flags & 8) && (bytes.readUInt32LE(local + 18) !== packed || bytes.readUInt32LE(local + 22) !== expanded)) invalid();
    workbookPresent ||= name.toString('utf8') === 'xl/workbook.xml';
    ranges.push({ start: local, stop });
    try {
      const actual = method === 0 ? packed : inflateRawSync(bytes.subarray(start, stop), { maxOutputLength: Math.max(1, expanded) }).byteLength;
      if (actual !== expanded) invalid();
    } catch {
      invalid();
    }
    offset = next;
  }
  if (offset !== end || !workbookPresent) invalid();
  ranges.sort((first, second) => first.start - second.start);
  if (ranges.some(({ start }, index) => index > 0 && start < ranges[index - 1].stop)) invalid();
}

function readWorkbook(name, data, xlsx) {
  const extension = name.toLowerCase().match(/\.([a-z]+)$/)?.[1];
  if (extension !== 'xlsx' && extension !== 'csv') {
    return { error: issue('FILE_TYPE', 'Wähle eine Excel-Datei (.xlsx) oder eine CSV-Datei (.csv).') };
  }
  const isText = extension === 'csv' && typeof data === 'string';
  const bytes = isText ? null : fileBytes(data);
  if (!isText && !bytes) return { error: issue('FILE_DATA', 'Die Dateidaten konnten nicht gelesen werden.') };
  const size = isText ? Buffer.byteLength(data, 'utf8') : bytes.length;
  if (size > LIMITS.fileBytes) return { error: issue('FILE_TOO_LARGE', 'Die Datei ist größer als 5 MB.') };
  if (!size) return { error: issue('FILE_EMPTY', 'Die Datei ist leer.') };
  if (!xlsx?.read || !xlsx.utils?.decode_range || !xlsx.utils?.encode_cell || !xlsx.utils?.encode_col) {
    throw new TypeError('Eine SheetJS-CE-Instanz muss als Option xlsx übergeben werden.');
  }
  const options = { raw: true, cellHTML: false, cellText: false, sheetRows: LIMITS.rows + 1 };
  try {
    if (extension === 'csv') {
      const csv = (isText ? data : new TextDecoder('utf-8', { fatal: true }).decode(bytes)).replace(/^\uFEFF/, '');
      return { workbook: xlsx.read(csv, { ...options, type: 'string' }) };
    }
    checkArchive(bytes);
    return { workbook: xlsx.read(bytes, { ...options, type: 'array' }) };
  } catch (error) {
    const message = extension === 'csv' ? 'Die CSV-Datei konnte nicht gelesen werden. Speichere sie als CSV UTF-8.' :
      (/^Die Excel-Datei /.test(error.message) ? error.message : 'Die Excel-Datei konnte nicht gelesen werden.');
    return { error: issue('FILE_UNREADABLE', message) };
  }
}

function readSheet(name, sheet, xlsx) {
  const bounds = sheet?.['!fullref'] ?? sheet?.['!ref'];
  if (!bounds) return { name, rows: [] };
  const { s: first, e: last } = xlsx.utils.decode_range(bounds);
  if (last.r >= LIMITS.rows || last.c >= LIMITS.columns) {
    return { name, rows: [], error: issue('SHEET_TOO_LARGE',
      `Das Blatt darf höchstens ${LIMITS.rows} Zeilen und ${LIMITS.columns} Spalten belegen.`, { sheet: name }) };
  }
  const rows = Array.from({ length: last.r - first.r + 1 }, (_, index) => {
    const number = first.r + index;
    const cells = Array.from({ length: last.c - first.c + 1 }, (_, offset) => {
      const column = first.c + offset;
      const cell = sheet[xlsx.utils.encode_cell({ r: number, c: column })];
      return { text: cleanText(cell?.v), type: cell?.t, formula: cell?.f !== undefined || cell?.F !== undefined, column: xlsx.utils.encode_col(column) };
    });
    return { number: number + 1, cells };
  });
  return { name, rows };
}

function heading(text) {
  const key = headingKey(text);
  if (COMPETENCY_HEADINGS.has(key)) return 'name';
  if (CRITERIA_HEADINGS.has(key)) return 'indicators';
  const match = cleanText(text).match(/^(?:(?:kompetenz[\s-]*)?stufe|niveau|level)[\s._-]*([0-9]+)\b/i);
  return match ? 'stage' + Number(match[1]) : null;
}

function headerFor(sheet) {
  let best = null;
  for (const row of sheet.rows.slice(0, LIMITS.headerRows)) {
    const fields = row.cells.map(({ text }) => heading(text));
    const score = new Set(fields.filter(field => field === 'name' || LEVEL_FIELDS.includes(field))).size;
    if (score >= 2 && (!best || score > best.score)) best = { row, fields, score };
    if (score === 5) break;
  }
  return best;
}

function chooseSheet(workbook, xlsx, errors) {
  const names = workbook.SheetNames ?? [];
  if (names.length > LIMITS.sheets) {
    errors.push(issue('TOO_MANY_SHEETS', `Die Arbeitsmappe darf höchstens ${LIMITS.sheets} Tabellenblätter enthalten.`));
    return null;
  }
  const rasterNames = names.filter(name => !CONTEXT_SHEETS.has(headingKey(name)));
  const preferred = SHEET_PREFERENCE.map(key => rasterNames.find(name => headingKey(name) === key)).find(Boolean);
  if (preferred) {
    const sheet = readSheet(preferred, workbook.Sheets[preferred], xlsx);
    if (sheet.error) errors.push(sheet.error);
    return { sheet, header: headerFor(sheet) };
  }
  const candidates = [];
  for (const name of rasterNames) {
    const sheet = readSheet(name, workbook.Sheets[name], xlsx);
    const header = headerFor(sheet);
    if (header) candidates.push({ sheet, header });
    if (rasterNames.length === 1 && sheet.error) errors.push(sheet.error);
  }
  const full = candidates.filter(({ header }) => header.score === 5);
  if (full.length === 1) return full[0];
  if (full.length > 1) {
    errors.push(issue('AMBIGUOUS_SHEET', 'Mehrere Blätter enthalten ein Raster. Benenne das gewünschte Blatt „Raster“.'));
    return null;
  }
  return candidates.sort((first, second) => second.header.score - first.header.score)[0] ?? null;
}

function validateHeader(sheet, header, errors) {
  if (!header) {
    errors.push(issue('NO_HEADER', 'Es fehlt eine Überschrift mit Kompetenzbereich sowie Stufe 1 bis 4.', { sheet: sheet?.name }));
    return null;
  }
  const columns = {};
  for (const [index, field] of header.fields.entries()) {
    if (!field) continue;
    const location = { sheet: sheet.name, row: header.row.number, column: header.row.cells[index].column };
    if (!Object.hasOwn(FIELD_NAMES, field)) {
      errors.push(issue('UNEXPECTED_LEVEL', 'Ein Kompetenzraster enthält genau die Stufen 1 bis 4.', location));
    } else if (Object.hasOwn(columns, field)) {
      errors.push(issue('DUPLICATE_HEADER', `Die Spalte „${FIELD_NAMES[field]}“ ist mehrfach vorhanden.`, location));
    } else {
      columns[field] = index;
    }
  }
  for (const field of ['name', ...LEVEL_FIELDS]) {
    if (!Object.hasOwn(columns, field)) {
      errors.push(issue('MISSING_HEADER', `Die Spalte „${FIELD_NAMES[field]}“ fehlt.`, { sheet: sheet.name, row: header.row.number }));
    }
  }
  return columns;
}

function readCompetencies(sheet, header, columns, errors, warnings) {
  const competencies = [];
  const seen = new Map();
  const fields = ['name', ...LEVEL_FIELDS, 'indicators'].filter(field => Object.hasOwn(columns, field));
  const locate = row => ({ sheet: sheet.name, row: row.number });
  if (!Object.hasOwn(columns, 'indicators')) {
    warnings.push(issue('NO_CRITERIA_COLUMN', 'Die Datei enthält keine Spalte mit Nachweiskriterien. Prüfe, ob du Beobachtungsmerkmale ergänzen möchtest.', { sheet: sheet.name, row: header.row.number }));
  }
  for (const row of sheet.rows.filter(row => row.number > header.row.number)) {
    if (!fields.some(field => row.cells[columns[field]].text || row.cells[columns[field]].formula)) continue;
    if (competencies.length === LIMITS.competencies) {
      errors.push(issue('TOO_MANY_COMPETENCIES', `Ein Raster darf höchstens ${LIMITS.competencies} Kompetenzbereiche enthalten.`, locate(row)));
      break;
    }
    const values = {};
    for (const field of fields) {
      const { text, type, formula, column } = row.cells[columns[field]];
      const location = { ...locate(row), column };
      const max = field === 'name' ? 150 : 750;
      const label = FIELD_NAMES[field];
      values[field] = text;
      if (formula || (text && type !== 's' && type !== 'str')) {
        errors.push(issue('TEXT_REQUIRED', `„${label}“ braucht einen festen Text.`, location));
      } else if (!text && field !== 'indicators') {
        errors.push(issue('MISSING_VALUE', `„${label}“ fehlt.`, location));
      } else if (text.length > max) {
        errors.push(issue('VALUE_TOO_LONG', `„${label}“ darf höchstens ${max} Zeichen enthalten.`, location));
      }
    }
    const levels = LEVEL_FIELDS.map(field => values[field]);
    const key = values.name.toLocaleLowerCase('de').replace(/\s+/g, ' ');
    if (key && seen.has(key)) {
      errors.push(issue('DUPLICATE_COMPETENCY', `Dieser Kompetenzbereich steht bereits in Zeile ${seen.get(key)}.`, { ...locate(row), column: row.cells[columns.name].column }));
    }
    if (key) seen.set(key, row.number);
    if (levels.some(text => text && !/^Ich\s/i.test(text))) {
      warnings.push(issue('I_STATEMENT', 'Prüfe die Ich-Form der Stufenbeschreibungen.', locate(row)));
    }
    const filled = levels.filter(Boolean);
    if (new Set(filled.map(text => text.toLocaleLowerCase('de').replace(/\s+/g, ' '))).size < filled.length) {
      warnings.push(issue('REPEATED_LEVEL', 'Mehrere Stufen sind gleich formuliert. Prüfe die fachliche Progression.', locate(row)));
    }
    if (Object.hasOwn(columns, 'indicators') && !values.indicators) {
      warnings.push(issue('MISSING_CRITERIA', 'Für diesen Bereich sind keine Nachweiskriterien eingetragen.', locate(row)));
    }
    competencies.push({ id: `k-${digest(key)}`, name: values.name, levels, indicators: values.indicators ?? '' });
  }
  if (!competencies.length) errors.push(issue('NO_COMPETENCIES', 'Unter der Überschrift fehlen die Kompetenzbereiche.', { sheet: sheet.name }));
  return competencies;
}

function readContext(name, workbook, sheet, header, xlsx, warnings) {
  const metadata = Object.fromEntries(Object.keys(META_FIELDS).map(field => [field, '']));
  const contextName = (workbook.SheetNames ?? []).find(candidate => CONTEXT_SHEETS.has(headingKey(candidate)));
  const context = contextName ? readSheet(contextName, workbook.Sheets[contextName], xlsx) : null;
  const locations = [
    { name: sheet.name, rows: sheet.rows.filter(row => row.number < header.row.number) },
    ...(context ? [context] : []),
  ];
  const declared = new Map();
  for (const location of locations) {
    if (location.error) warnings.push(issue('CONTEXT_TOO_LARGE', 'Das Kontextblatt ist zu groß und wurde übersprungen.', { sheet: location.name }));
    for (const row of location.rows) {
      const field = META_BY_LABEL.get(headingKey(row.cells[0]?.text));
      const value = row.cells[1];
      if (!field || !value?.text) continue;
      const where = { sheet: location.name, row: row.number, column: value.column };
      if (declared.has(field) && value.text !== declared.get(field).value.text) {
        warnings.push(issue('CONTEXT_CONFLICT', 'Für dieses Kontextfeld stehen zwei Angaben in der Datei. Prüfe den zuletzt gelesenen Wert.', where));
      }
      declared.set(field, { value, where });
    }
  }
  for (const [field, { value, where }] of declared) {
    if (value.formula) {
      warnings.push(issue('CONTEXT_FORMULA', 'Ein Kontextfeld enthält eine Formel und wurde ausgelassen.', where));
      continue;
    }
    if (field === 'dqr' && !/^[1-8]$/.test(value.text)) {
      warnings.push(issue('DQR_INVALID', 'Die DQR-Angabe muss eine Zahl von 1 bis 8 sein. Prüfe den Abschluss.', where));
      continue;
    }
    if (value.text.length > META_FIELDS[field].max) {
      warnings.push(issue('CONTEXT_TOO_LONG', 'Ein Kontextfeld überschreitet die zulässige Länge und wurde ausgelassen.', where));
      continue;
    }
    if (field === 'sourceUrl') {
      let link;
      try { link = new URL(value.text); } catch {}
      if (!link || link.protocol !== 'https:' || link.username || link.password) {
        warnings.push(issue('SOURCE_URL_INVALID', 'Prüfe den Quellenlink. Erwartet wird eine HTTPS-Adresse.', where));
        continue;
      }
    }
    metadata[field] = value.text;
  }
  if (!metadata.dqr && !declared.has('dqr')) {
    warnings.push(issue('DQR_OPEN', 'Die DQR-Einordnung ist offen. Prüfe den angestrebten Abschluss.'));
  }
  metadata.title ||= cleanText(name.replace(/\.[^.]+$/, '')).slice(0, META_FIELDS.title.max) || 'Kompetenzraster';
  return metadata;
}

/** Normalize a local .xlsx or UTF-8 .csv. xlsx is the vendored SheetJS CE instance. */
function importRubric({ name = '', data } = {}, { xlsx } = {}) {
  const source = { name: String(name).split(/[\\/]/).pop().trim(), sheet: null, headerRow: null };
  const errors = [];
  const warnings = [];
  const report = { ok: false, draft: null, errors, warnings, source };
  const { workbook, error } = readWorkbook(source.name, data, xlsx);
  if (error) {
    errors.push(error);
    return report;
  }
  const found = chooseSheet(workbook, xlsx, errors);
  if (found) {
    source.sheet = found.sheet.name;
    source.headerRow = found.header?.row.number ?? null;
  }
  if (errors.length) return report;
  const columns = validateHeader(found?.sheet, found?.header, errors);
  if (errors.length) return report;
  const competencies = readCompetencies(found.sheet, found.header, columns, errors, warnings);
  const metadata = readContext(source.name, workbook, found.sheet, found.header, xlsx, warnings);
  if (errors.length) return report;
  report.ok = true;
  report.draft = { id: `raster-${digest(JSON.stringify({ ...metadata, competencies }))}`, version: 0, ...metadata, competencies };
  return report;
}

module.exports = { importRubric, LIMITS };
