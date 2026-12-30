// One-off: fills Kwota EUR / Kwota PLN / Kurs / Razem PLN for existing sales
// rows and regenerates PDFs of foreign-currency / foreign-buyer invoices.
//
//   node backfill_currency.js            dry run, changes nothing
//   node backfill_currency.js --apply    writes to the sheet and Drive
//   --from=2026-02-01                    start date (default: SYNC_START_DATE)
const xml2js = require('xml2js');
const config = require('./config');
const { createSession, invoiceMetadataPages, downloadInvoiceXml } = require('./ksef_client');
const { parseInvoice, generatePdf } = require('./pdf_generator');
const { resolveRate, currencyAmounts } = require('./currency');
const {
  authorize, readCurrencyColumns, writeCurrencyColumns, ensureSaleHeaderColumns, updateOutgoingDriveLink,
} = require('./sheets_client');
const { replacePdf } = require('./drive_client');

const APPLY = process.argv.includes('--apply');
const fromArg = process.argv.find(a => a.startsWith('--from='))?.slice(7);

function stopOnConflict({ conflict }) {
  if (conflict) throw new Error(`Columns T..W are already in use, nothing was written. ${conflict}`);
}

(async () => {
  const from = `${(fromArg || config.sync.startDate).slice(0, 10)}T00:00:00`;
  const to = `${new Date().toISOString().slice(0, 10)}T23:59:59`;
  console.log(APPLY ? '*** APPLY: the sheet and Drive will be changed ***' : '*** DRY RUN: nothing will be changed ***');

  const auth = await authorize();
  const before = await readCurrencyColumns(auth);
  stopOnConflict(before);
  const inSheet = new Set(before.rows.map(r => r.ksefNumber).filter(Boolean));

  const client = await createSession();
  const meta = new Map();
  for await (const page of invoiceMetadataPages(client, 'Subject1', from, to, 250)) {
    for (const inv of page) if (inSheet.has(inv.ksefNumber)) meta.set(inv.ksefNumber, inv);
  }

  const amounts = new Map();
  const pdfs = [];
  const problems = [];
  const foreign = [];
  for (const [ksefNum, inv] of meta) {
    const idType = String(inv.buyer?.identifier?.type || '').toLowerCase();
    const isForeign = inv.currency !== 'PLN' || !['nip', 'none', ''].includes(idType);
    if (!isForeign) {
      amounts.set(ksefNum, currencyAmounts(inv.currency, inv.grossAmount));
      continue;
    }
    try {
      const xml = await downloadInvoiceXml(client, ksefNum);
      const data = parseInvoice(await xml2js.parseStringPromise(xml, {
        tagNameProcessors: [xml2js.processors.stripPrefix],
      }));
      pdfs.push({ ksefNum, buffer: await generatePdf(data, ksefNum) });
      let resolved = { rate: null, source: 'NO RATE' };
      try { resolved = await resolveRate(data); } catch (err) { problems.push(`${inv.invoiceNumber}: ${err.message}`); }
      const a = currencyAmounts(data.currency, data.grossTotal, resolved.rate);
      amounts.set(ksefNum, a);
      foreign.push({
        invoice: inv.invoiceNumber, country: data.buyer.country, currency: data.currency,
        gross: data.grossTotal, rate: a.rate, source: resolved.source || '', totalPln: a.totalPln,
      });
    } catch (err) {
      problems.push(`${inv.invoiceNumber}: ${err.message}`);
    }
  }

  // Re-read just before writing: rows may have been sorted or added meanwhile
  const now = await readCurrencyColumns(auth);
  stopOnConflict(now);
  const updates = [];
  let notFound = 0;
  for (const row of now.rows) {
    if (row.filled) continue;
    const a = amounts.get(row.ksefNumber);
    if (!a) { notFound++; continue; }
    updates.push({ rowNumber: row.rowNumber, values: [a.eur, a.pln, a.rate, a.totalPln] });
  }

  console.log('\nForeign invoices:');
  console.table(foreign);
  console.log(`Rows to fill: ${updates.length}`);
  console.log(`PDFs to regenerate: ${pdfs.length}`);
  console.log(`Rows left blank (not found in KSeF for this period): ${notFound}`);
  if (problems.length) console.log(`Problems:\n  ${problems.join('\n  ')}`);

  if (!APPLY) {
    console.log('\nDry run finished. Run again with --apply to write.');
    return;
  }

  await ensureSaleHeaderColumns(auth);
  await writeCurrencyColumns(auth, updates);
  console.log('Sheet updated');
  for (const { ksefNum, buffer } of pdfs) {
    try {
      const link = await replacePdf(auth, buffer, `${ksefNum}.pdf`);
      await updateOutgoingDriveLink(auth, ksefNum, link);
      console.log(`PDF regenerated: ${ksefNum}`);
    } catch (err) {
      console.error(`PDF FAILED: ${ksefNum}: ${err.message}`);
      process.exitCode = 1;
    }
  }
  console.log('Done');
})().catch((err) => {
  console.error('Error:', err.message);
  if (err.response) console.error('HTTP', err.response.status, JSON.stringify(err.response.data));
  process.exit(1);
});
