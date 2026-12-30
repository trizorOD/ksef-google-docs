const { google } = require('googleapis');
const fs = require('fs');
const http = require('http');
const url = require('url');
const config = require('./config');
const { currencyAmounts } = require('./currency');

const SHEET_ID = config.google.sheetId;
const OAUTH_CLIENT_PATH = './oauth-client.json';
const TOKEN_PATH = './token.json';
const SCOPES = [
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/drive.file',
];

// Extra columns prepended to the outgoing (Subject1) sheet
const EXTRA_SALE_COLUMNS = [
  'invoiceNumber',
  'buyerName',
  'issueDate',
  'acquisitionDate',
  'dueDatePlaceholder',
  'paymentDatePlaceholder',
  'grossAmount',
  'paymentStatusPlaceholder',
  'notesPlaceholder',
  'isCorrectiveInvoice',
  'driveLink',
];

const EXTRA_SALE_HEADERS = [
  'Invoice',
  'Buyer',
  'Issue date',
  'Date added to KSeF',
  'Due date',
  'Date of payment',
  'Sum',
  'Status of payment',
  '',
  'Corrective invoice',
  'Link to invoice',
];

// Extra columns prepended to the incoming (Subject2) sheet
const EXTRA_PURCHASE_COLUMNS = [
  'invoiceNumber',
  'grossAmount',
  'paymentStatusPlaceholder',
  'issueDate',
  'acquisitionDate',
  'paymentDatePlaceholder',
  'dueDatePlaceholder',
  'commentsPlaceholder',
  'sellerName',
  'paymentMethodPlaceholder',
  'driveLink',
  'correctiveDriveLink',
];

const EXTRA_PURCHASE_HEADERS = [
  'No of invoice',
  'Sum',
  'Status of payment',
  'Issue date',
  'Date added to KSeF',
  'Date of payment',
  'Due date',
  '',
  'Seller',
  'Method of payment',
  'Link to invoice',
  'Link to corrective invoice',
];

// Base columns for outgoing (Sprzedaż / Subject1) — trimmed set
const COLUMNS_SALE = [
  'ksefNumber',
  'netAmount',
  'grossAmount',
  'vatAmount',
  // Column P in the live sheet: a manually maintained "Overdue days" column
  // (formula, filled in by the user) that predates this schema. Left blank
  // here on purpose — never write a value into it — so new synced rows
  // don't clobber whatever formula the user has in that column, and so the
  // reminder-tracking columns below land at Q/R instead of colliding with it.
  'overdueDaysPlaceholder',
  'reminderSentPlaceholder',
  'overdueSentPlaceholder',
  'finalNoticeSentPlaceholder',
  // T..W — appended at the end so existing columns (and the Apps Scripts
  // that read them by position) do not move.
  'amountEur',
  'amountPln',
  'exchangeRate',
  'totalPln',
];

const HEADERS_SALE = [
  'Numer KSeF',
  'Kwota netto',
  'Kwota brutto',
  'Kwota VAT',
  'Overdue days',
  'Reminder sent',
  'Overdue email sent',
  'Final notice sent',
  'Kwota EUR',
  'Kwota PLN',
  'Kurs',
  'Razem PLN',
];

// Base columns for incoming (Zakupy / Subject2) — trimmed set
const COLUMNS_PURCHASE = [
  'ksefNumber',
  'sellerNip',
];

const HEADERS_PURCHASE = [
  'Numer KSeF',
  'NIP sprzedawcy',
];

// Base columns for incoming (Zakupy / Subject2) — full set
const COLUMNS = [
  'ksefNumber',
  'invoiceNumber',
  'issueDate',
  'invoicingDate',
  'acquisitionDate',
  'permanentStorageDate',
  'sellerNip',
  'sellerName',
  'buyerIdentifierType',
  'buyerIdentifierValue',
  'buyerName',
  'netAmount',
  'grossAmount',
  'vatAmount',
  'currency',
  'invoicingMode',
  'invoiceType',
  'formCodeSystemCode',
  'isSelfInvoicing',
  'hasAttachment',
];

const HEADERS = [
  'Numer KSeF',
  'Numer faktury',
  'Data wystawienia',
  'Data fakturowania',
  'Data nabycia',
  'Data trwałego przechowywania',
  'NIP sprzedawcy',
  'Nazwa sprzedawcy',
  'Typ ID nabywcy',
  'ID nabywcy',
  'Nazwa nabywcy',
  'Kwota netto',
  'Kwota brutto',
  'Kwota VAT',
  'Waluta',
  'Tryb fakturowania',
  'Typ faktury',
  'Kod formularza',
  'Samofakturowanie',
  'Załącznik',
];

// OAuth2: open browser for consent, get token, save to token.json
function getAuthClient() {
  if (!fs.existsSync(OAUTH_CLIENT_PATH)) {
    throw new Error(`OAuth client file not found: ${OAUTH_CLIENT_PATH}`);
  }
  const { installed } = JSON.parse(fs.readFileSync(OAUTH_CLIENT_PATH, 'utf8'));
  return new google.auth.OAuth2(
    installed.client_id,
    installed.client_secret,
    'http://localhost:3001/oauth2callback'
  );
}

async function authorize() {
  const oAuth2Client = getAuthClient();

  if (fs.existsSync(TOKEN_PATH)) {
    const token = JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'));
    oAuth2Client.setCredentials(token);
    // Auto-save refreshed tokens
    oAuth2Client.on('tokens', (tokens) => {
      const current = fs.existsSync(TOKEN_PATH)
        ? JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'))
        : {};
      fs.writeFileSync(TOKEN_PATH, JSON.stringify({ ...current, ...tokens }));
    });
    return oAuth2Client;
  }

  return getNewToken(oAuth2Client);
}

function getNewToken(oAuth2Client) {
  return new Promise((resolve, reject) => {
    const authUrl = oAuth2Client.generateAuthUrl({ access_type: 'offline', scope: SCOPES });

    console.log('\n--- Google OAuth2 Authorization Required ---');
    console.log('Opening browser for authorization...');
    console.log('If browser does not open, visit this URL manually:\n');
    console.log(authUrl);
    console.log('\n--------------------------------------------\n');

    // Try to open browser
    const open = (u) => {
      const { exec } = require('child_process');
      const cmd =
        process.platform === 'win32'
          ? `start "" "${u}"`
          : process.platform === 'darwin'
          ? `open "${u}"`
          : `xdg-open "${u}"`;
      exec(cmd);
    };
    open(authUrl);

    // Local callback server on port 3001
    const server = http.createServer(async (req, res) => {
      const parsed = url.parse(req.url, true);
      if (parsed.pathname !== '/oauth2callback') return;

      const code = parsed.query.code;
      if (!code) {
        res.end('No code received.');
        server.close();
        return reject(new Error('OAuth: no code in callback'));
      }

      res.end('<html><body><h2>Authorization successful! You can close this tab.</h2></body></html>');
      server.close();

      try {
        const { tokens } = await oAuth2Client.getToken(code);
        oAuth2Client.setCredentials(tokens);
        fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens));
        console.log('Google OAuth2: token saved to', TOKEN_PATH);
        resolve(oAuth2Client);
      } catch (err) {
        reject(err);
      }
    });

    server.listen(3001, () => {
      console.log('Waiting for OAuth callback on http://localhost:3001/oauth2callback ...');
    });

    server.on('error', reject);
  });
}

function colValue(col, inv) {
  switch (col) {
    case 'ksefNumber':              return inv.ksefReferenceNumber || inv.ksefNumber || '';
    case 'invoiceNumber':           return inv.invoiceNumber || '';
    case 'issueDate':               return inv.issueDate || '';
    case 'invoicingDate':           return inv.invoicingDate || '';
    case 'acquisitionDate':         return inv.acquisitionDate ? inv.acquisitionDate.split('T')[0] : '';
    case 'permanentStorageDate':    return inv.permanentStorageDate ? inv.permanentStorageDate.split('T')[0] : '';
    case 'sellerNip':               return inv.seller?.nip || '';
    case 'sellerName':              return inv.seller?.name || '';
    case 'buyerIdentifierType':     return inv.buyer?.identifier?.type || '';
    case 'buyerIdentifierValue':    return inv.buyer?.identifier?.value || '';
    case 'buyerName':               return inv.buyer?.name || '';
    case 'netAmount':               return inv.netAmount ?? '';
    case 'grossAmount':             return inv.grossAmount ?? '';
    case 'vatAmount':               return inv.vatAmount ?? '';
    case 'currency':                return inv.currency || '';
    case 'invoicingMode':           return inv.invoicingMode || '';
    case 'invoiceType':             return inv.invoiceType || '';
    case 'formCodeSystemCode':      return inv.formCode?.systemCode || '';
    case 'isSelfInvoicing':         return inv.isSelfInvoicing ? 'TAK' : 'NIE';
    case 'hasAttachment':           return inv.hasAttachment ? 'TAK' : 'NIE';
    // extra sale columns
    case 'dueDatePlaceholder':        return inv._dueDate || '';
    case 'paymentDatePlaceholder':    return '';
    case 'paymentStatusPlaceholder':  return inv._paymentStatus || '';
    case 'paymentMethodPlaceholder':  return inv._payForm || '';
    case 'isCorrectiveInvoice':       return inv.invoiceType?.toUpperCase() === 'KOR' ? 'TAK' : '';
    case 'driveLink':                 return inv._driveLink || '';
    case 'correctiveDriveLink':       return inv._correctiveDriveLink || '';
    // null (not '') — an empty string is still a written value and blocks
    // the user's ARRAYFORMULA in P2 from spilling into new rows. null
    // leaves the cell genuinely untouched so the formula auto-extends.
    case 'overdueDaysPlaceholder':    return null;
    case 'reminderSentPlaceholder':   return '';
    case 'overdueSentPlaceholder':    return '';
    case 'finalNoticeSentPlaceholder': return '';
    case 'amountEur':               return currencyAmounts(inv.currency, inv.grossAmount, inv._rate).eur;
    case 'amountPln':               return currencyAmounts(inv.currency, inv.grossAmount, inv._rate).pln;
    case 'exchangeRate':            return currencyAmounts(inv.currency, inv.grossAmount, inv._rate).rate;
    case 'totalPln':                return currencyAmounts(inv.currency, inv.grossAmount, inv._rate).totalPln;
    default:                        return '';
  }
}

function invoiceToRow(inv, extraColumns, baseCols) {
  const base = baseCols || COLUMNS;
  const cols = extraColumns ? [...extraColumns, ...base] : base;
  return cols.map((col) => colValue(col, inv));
}

function invoiceToSaleRow(inv) {
  return invoiceToRow(inv, EXTRA_SALE_COLUMNS, COLUMNS_SALE);
}

async function ensureSheet(sheets, sheetTitle) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID });
  const existing = meta.data.sheets.find((s) => s.properties.title === sheetTitle);
  if (existing) return;

  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: SHEET_ID,
    requestBody: {
      requests: [{ addSheet: { properties: { title: sheetTitle } } }],
    },
  });
}

async function writeInvoicesToSheet(auth, invoices, sheetTitle, extraColumns, extraHeaders, baseCols, baseHdrs) {
  if (!invoices.length) {
    console.log(`Sheets: no invoices for "${sheetTitle}", skipping`);
    return;
  }

  const sheets = google.sheets({ version: 'v4', auth });
  await ensureSheet(sheets, sheetTitle);

  // Read all existing data to check for duplicates and header presence
  const existingData = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: `'${sheetTitle}'`,
  });
  const existingRows = existingData.data.values || [];
  const hasHeader = existingRows.length > 0;

  // Find which column index holds the KSeF number in the written rows
  const allCols = extraColumns ? [...extraColumns, ...(baseCols || COLUMNS)] : (baseCols || COLUMNS);
  const ksefColIndex = allCols.indexOf('ksefNumber');

  // Collect existing KSeF numbers (skip header row)
  const existingKsefNums = new Set();
  if (hasHeader && ksefColIndex >= 0) {
    for (let i = 1; i < existingRows.length; i++) {
      const val = existingRows[i][ksefColIndex];
      if (val) existingKsefNums.add(val);
    }
  }

  // Filter out already-present invoices
  const newInvoices = invoices.filter(inv => {
    const ksefNum = inv.ksefReferenceNumber || inv.ksefNumber || '';
    return !existingKsefNums.has(ksefNum);
  });

  if (!newInvoices.length) {
    console.log(`Sheets: all ${invoices.length} invoices already present in "${sheetTitle}", skipping`);
    return;
  }

  const usedHdrs = baseHdrs || HEADERS;
  const headers = extraHeaders ? [...extraHeaders, ...usedHdrs] : usedHdrs;
  const dataRows = newInvoices.map((inv) => invoiceToRow(inv, extraColumns, baseCols));
  const rows = hasHeader ? dataRows : [headers, ...dataRows];

  await sheets.spreadsheets.values.append({
    spreadsheetId: SHEET_ID,
    range: `'${sheetTitle}'!A1`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: rows },
  });

  console.log(`Sheets: appended ${newInvoices.length} new rows to "${sheetTitle}" (${invoices.length - newInvoices.length} duplicates skipped)`);
}

async function syncToSheets(outgoing, incoming, auth) {
  if (!auth) auth = await authorize();
  await Promise.all([
    writeInvoicesToSheet(auth, outgoing, 'Sprzedaż (Subject1)', EXTRA_SALE_COLUMNS, EXTRA_SALE_HEADERS, COLUMNS_SALE, HEADERS_SALE),
    writeInvoicesToSheet(auth, incoming, 'Zakupy (Subject2)', EXTRA_PURCHASE_COLUMNS, EXTRA_PURCHASE_HEADERS, COLUMNS_PURCHASE, HEADERS_PURCHASE),
  ]);
}

async function writeOutgoing(auth, invoices) {
  return writeInvoicesToSheet(auth, invoices, 'Sprzedaż (Subject1)', EXTRA_SALE_COLUMNS, EXTRA_SALE_HEADERS, COLUMNS_SALE, HEADERS_SALE);
}

async function writeIncoming(auth, invoices) {
  return writeInvoicesToSheet(auth, invoices, 'Zakupy (Subject2)', EXTRA_PURCHASE_COLUMNS, EXTRA_PURCHASE_HEADERS, COLUMNS_PURCHASE, HEADERS_PURCHASE);
}

async function getExistingKsefNums(auth, sheetTitle, allCols) {
  const sheets = google.sheets({ version: 'v4', auth });
  const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID });
  if (!meta.data.sheets.find(s => s.properties.title === sheetTitle)) return new Set();

  const data = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: `'${sheetTitle}'`,
  });
  const rows = data.data.values || [];
  const ksefIdx = allCols.indexOf('ksefNumber');
  if (ksefIdx < 0 || rows.length <= 1) return new Set();

  const result = new Set();
  for (let i = 1; i < rows.length; i++) {
    if (rows[i][ksefIdx]) result.add(rows[i][ksefIdx]);
  }
  return result;
}

async function getExistingOutgoing(auth) {
  return getExistingKsefNums(auth, 'Sprzedaż (Subject1)', [...EXTRA_SALE_COLUMNS, ...COLUMNS_SALE]);
}

async function getExistingIncoming(auth) {
  return getExistingKsefNums(auth, 'Zakupy (Subject2)', [...EXTRA_PURCHASE_COLUMNS, ...COLUMNS_PURCHASE]);
}

async function updateCorrectiveDriveLink(auth, originalKsefNum, driveLink, force = false) {
  const sheetTitle = 'Zakupy (Subject2)';
  const allCols = [...EXTRA_PURCHASE_COLUMNS, ...COLUMNS_PURCHASE];
  const ksefIdx = allCols.indexOf('ksefNumber');
  const linkIdx = allCols.indexOf('correctiveDriveLink');

  const sheets = google.sheets({ version: 'v4', auth });
  const data = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: `'${sheetTitle}'`,
  });
  const rows = data.data.values || [];

  for (let i = 1; i < rows.length; i++) {
    if (rows[i][ksefIdx] !== originalKsefNum) continue;
    if (rows[i][linkIdx] && !force) return false; // already set
    const col = String.fromCharCode(65 + linkIdx);
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID,
      range: `'${sheetTitle}'!${col}${i + 1}`,
      valueInputOption: 'RAW',
      requestBody: { values: [[driveLink]] },
    });
    return true;
  }
  return null; // original row not found
}

// Overwrites the 'driveLink' cell for the row matching ksefNum in the given
// sheet. Returns true if a row was found and updated, false otherwise.
async function updateDriveLinkForKsef(auth, sheetTitle, allCols, ksefNum, driveLink) {
  const ksefIdx = allCols.indexOf('ksefNumber');
  const linkIdx = allCols.indexOf('driveLink');
  if (ksefIdx < 0 || linkIdx < 0) return false;

  const sheets = google.sheets({ version: 'v4', auth });
  const data = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: `'${sheetTitle}'`,
  });
  const rows = data.data.values || [];

  for (let i = 1; i < rows.length; i++) {
    if (rows[i][ksefIdx] !== ksefNum) continue;
    const col = String.fromCharCode(65 + linkIdx);
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID,
      range: `'${sheetTitle}'!${col}${i + 1}`,
      valueInputOption: 'RAW',
      requestBody: { values: [[driveLink]] },
    });
    return true;
  }
  return false;
}

async function updateOutgoingDriveLink(auth, ksefNum, driveLink) {
  return updateDriveLinkForKsef(auth, 'Sprzedaż (Subject1)', [...EXTRA_SALE_COLUMNS, ...COLUMNS_SALE], ksefNum, driveLink);
}

async function updateIncomingDriveLink(auth, ksefNum, driveLink) {
  return updateDriveLinkForKsef(auth, 'Zakupy (Subject2)', [...EXTRA_PURCHASE_COLUMNS, ...COLUMNS_PURCHASE], ksefNum, driveLink);
}

function coerceCellText(value) {
  return value === null || value === undefined ? '' : String(value);
}

function normalizeSheetDate(value) {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'number') {
    // Google Sheets date serial number: days since the 1899-12-30 epoch.
    const ms = Math.round((value - 25569) * 86400 * 1000); // 25569 = days from 1899-12-30 to 1970-01-01
    const d = new Date(ms);
    const yyyy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }
  return String(value);
}

function parseSaleRowsForReminders(rawRows) {
  const allCols = [...EXTRA_SALE_COLUMNS, ...COLUMNS_SALE];
  const idx = (name) => allCols.indexOf(name);
  const result = [];

  for (let i = 1; i < rawRows.length; i++) {
    const r = rawRows[i];
    const invoiceNumber = coerceCellText(r[idx('invoiceNumber')]);
    if (!invoiceNumber) continue;

    result.push({
      rowNumber: i + 1,
      invoiceNumber,
      buyerName: coerceCellText(r[idx('buyerName')]),
      issueDate: normalizeSheetDate(r[idx('issueDate')]),
      dueDate: normalizeSheetDate(r[idx('dueDatePlaceholder')]),
      grossAmount: r[idx('grossAmount')] || '',
      status: coerceCellText(r[idx('paymentStatusPlaceholder')]),
      ksefNumber: coerceCellText(r[idx('ksefNumber')]),
      reminderSent: coerceCellText(r[idx('reminderSentPlaceholder')]),
      overdueSent: coerceCellText(r[idx('overdueSentPlaceholder')]),
      finalNoticeSent: coerceCellText(r[idx('finalNoticeSentPlaceholder')]),
    });
  }

  return result;
}

function parseContactsRows(rawRows) {
  const map = new Map();
  for (let i = 1; i < rawRows.length; i++) {
    const name = (rawRows[i][0] || '').trim().toLowerCase();
    const email = (rawRows[i][4] || '').trim();
    if (name && email) map.set(name, email);
  }
  return map;
}

function computeMissingHeaders(currentHeaders, expectedHeaders) {
  if (currentHeaders.length >= expectedHeaders.length) return null;
  return {
    startColIndex: currentHeaders.length,
    missing: expectedHeaders.slice(currentHeaders.length),
  };
}

const SALE_TITLE = 'Sprzedaż (Subject1)';
const CURRENCY_HEADERS = ['Kwota EUR', 'Kwota PLN', 'Kurs', 'Razem PLN'];

// Current state of the sales sheet for the currency backfill. conflict is set
// when T..W already hold somebody else's columns.
async function readCurrencyColumns(auth) {
  const sheets = google.sheets({ version: 'v4', auth });
  const data = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID, range: `'${SALE_TITLE}'`, valueRenderOption: 'UNFORMATTED_VALUE',
  });
  return parseCurrencyColumns(data.data.values || []);
}

function parseCurrencyColumns(rawRows) {
  const allCols = [...EXTRA_SALE_COLUMNS, ...COLUMNS_SALE];
  const start = allCols.indexOf('amountEur');
  const ksefIdx = allCols.indexOf('ksefNumber');
  const header = rawRows[0] || [];
  const isBlank = (v) => v === undefined || v === null || v === '';
  const headerOk = CURRENCY_HEADERS.every((h, i) => header[start + i] === h);
  const headerBlank = header.slice(start).every(isBlank);
  const dataPresent = rawRows.slice(1).some(r => r.slice(start).some(v => !isBlank(v)));
  let conflict = '';
  if (!headerOk && !headerBlank) conflict = `row 1 from column T: ${JSON.stringify(header.slice(start))}`;
  else if (!headerOk && dataPresent) conflict = 'there is data in T or further right without our headers';

  const rows = rawRows.slice(1).map((r, i) => ({
    rowNumber: i + 2,
    invoiceNumber: coerceCellText(r[0]),
    ksefNumber: coerceCellText(r[ksefIdx]),
    filled: !isBlank(r[start + 3]),
  })).filter(r => r.invoiceNumber || r.ksefNumber);
  return { conflict, rows };
}

// updates: [{ rowNumber, values: [eur, pln, rate, total] }]
async function writeCurrencyColumns(auth, updates) {
  if (!updates.length) return;
  const sheets = google.sheets({ version: 'v4', auth });
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: SHEET_ID,
    requestBody: {
      valueInputOption: 'RAW',
      data: updates.map(u => ({ range: `'${SALE_TITLE}'!T${u.rowNumber}:W${u.rowNumber}`, values: [u.values] })),
    },
  });
}

async function ensureSaleHeaderColumns(auth) {
  const sheetTitle = 'Sprzedaż (Subject1)';
  const sheets = google.sheets({ version: 'v4', auth });
  const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID });
  const sheet = meta.data.sheets.find((s) => s.properties.title === sheetTitle);
  if (!sheet) return;

  const expectedHeaders = [...EXTRA_SALE_HEADERS, ...HEADERS_SALE];
  const data = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: `'${sheetTitle}'!1:1`,
  });
  const currentHeaders = (data.data.values && data.data.values[0]) || [];
  const diff = computeMissingHeaders(currentHeaders, expectedHeaders);
  if (!diff) return;

  // Writing past the grid edge is an error, so widen the sheet first
  const columnCount = sheet.properties.gridProperties?.columnCount;
  if (columnCount && columnCount < expectedHeaders.length) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: {
        requests: [{ appendDimension: {
          sheetId: sheet.properties.sheetId, dimension: 'COLUMNS', length: expectedHeaders.length - columnCount,
        } }],
      },
    });
  }

  const startCol = String.fromCharCode(65 + diff.startColIndex);
  await sheets.spreadsheets.values.update({
    spreadsheetId: SHEET_ID,
    range: `'${sheetTitle}'!${startCol}1`,
    valueInputOption: 'RAW',
    requestBody: { values: [diff.missing] },
  });
}

async function getSaleRowsForReminders(auth) {
  const sheets = google.sheets({ version: 'v4', auth });
  const data = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: `'Sprzedaż (Subject1)'`,
    // UNFORMATTED_VALUE so Sum comes back as a plain number, not a
    // locale-formatted display string (e.g. "1 234,56").
    valueRenderOption: 'UNFORMATTED_VALUE',
  });
  return parseSaleRowsForReminders(data.data.values || []);
}

async function getContacts(auth) {
  const sheetTitle = 'Contacts';
  const sheets = google.sheets({ version: 'v4', auth });
  const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID });
  if (!meta.data.sheets.find((s) => s.properties.title === sheetTitle)) return new Map();

  const data = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: `'${sheetTitle}'`,
  });
  return parseContactsRows(data.data.values || []);
}

async function updateSaleCell(auth, rowNumber, colName, value) {
  const sheetTitle = 'Sprzedaż (Subject1)';
  const allCols = [...EXTRA_SALE_COLUMNS, ...COLUMNS_SALE];
  const colIndex = allCols.indexOf(colName);
  const col = String.fromCharCode(65 + colIndex);

  const sheets = google.sheets({ version: 'v4', auth });
  await sheets.spreadsheets.values.update({
    spreadsheetId: SHEET_ID,
    range: `'${sheetTitle}'!${col}${rowNumber}`,
    valueInputOption: 'RAW',
    requestBody: { values: [[value]] },
  });
}

async function markReminderSent(auth, rowNumber, dateStr) {
  return updateSaleCell(auth, rowNumber, 'reminderSentPlaceholder', dateStr);
}

async function markOverdueSent(auth, rowNumber, dateStr) {
  return updateSaleCell(auth, rowNumber, 'overdueSentPlaceholder', dateStr);
}

async function markFinalNoticeSent(auth, rowNumber, dateStr) {
  return updateSaleCell(auth, rowNumber, 'finalNoticeSentPlaceholder', dateStr);
}

module.exports = {
  authorize, syncToSheets, writeOutgoing, writeIncoming, getExistingOutgoing, getExistingIncoming,
  updateCorrectiveDriveLink, updateOutgoingDriveLink, updateIncomingDriveLink,
  parseSaleRowsForReminders, parseContactsRows, computeMissingHeaders,
  normalizeSheetDate, coerceCellText,
  readCurrencyColumns, parseCurrencyColumns, writeCurrencyColumns, invoiceToSaleRow,
  ensureSaleHeaderColumns, getSaleRowsForReminders, getContacts,
  markReminderSent, markOverdueSent, markFinalNoticeSent,
};
