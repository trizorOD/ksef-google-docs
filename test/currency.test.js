const test = require('node:test');
const assert = require('node:assert/strict');
const { rateReferenceDate, fetchNbpRate, resolveRate, currencyAmounts } = require('../currency');
const { parseInvoice } = require('../pdf_generator');
const { invoiceToSaleRow, parseCurrencyColumns } = require('../sheets_client');

function parsedInvoice(fa = {}, line = {}) {
  return { Faktura: {
    Podmiot1: [{ DaneIdentyfikacyjne: [{ NIP: ['1133105750'], Nazwa: ['Seller'] }], Adres: [{ KodKraju: ['PL'], AdresL1: ['Warszawa'] }] }],
    Podmiot2: [{ DaneIdentyfikacyjne: [{ KodUE: ['DE'], NrVatUE: ['123456789'], Nazwa: ['Käufer GmbH'] }], Adres: [{ KodKraju: ['DE'], AdresL1: ['Berlin'] }] }],
    Fa: [{ KodWaluty: ['EUR'], P_1: ['2026-12-10'], P_2: ['1/12/2026'], P_6: ['2026-12-08'], P_15: ['1000.00'], FaWiersz: [{ P_7: ['Wine'], ...line }], ...fa }],
  } };
}

test('buyer country and EU VAT number come from the XML', () => {
  const d = parseInvoice(parsedInvoice());
  assert.equal(d.buyer.country, 'Niemcy');
  assert.equal(d.seller.country, 'Polska');
  assert.equal(d.buyer.vatUe, 'DE123456789');
});

test('0% intra-EU amount and VAT in PLN are parsed', () => {
  const d = parseInvoice(parsedInvoice({ P_13_6_2: ['1000.00'], P_14_1W: ['10.50'], P_14_2W: ['1.25'] }));
  assert.equal(d.isWdt, true);
  assert.equal(d.vatRows[0].rateLabel, '0% WDT');
  assert.equal(d.vatPln, '11.75');
});

test('rate from the invoice wins over NBP', async () => {
  const d = parseInvoice(parsedInvoice({}, { KursWaluty: ['4.2512'] }));
  const r = await resolveRate(d, () => { throw new Error('must not be called'); });
  assert.deepEqual(r, { rate: 4.2512, source: 'invoice' });
});

test('NBP fallback takes the last publication before the reference date', async () => {
  let url;
  const get = async (u) => { url = u; return { data: { rates: [{ mid: 4.1 }, { mid: 4.2 }] } }; };
  assert.equal(await fetchNbpRate('EUR', '2026-12-10', get), 4.2);
  assert.match(url, /\/eur\/2026-11-30\/2026-12-09\/$/);
});

test('reference date: earlier of issue/delivery, but issue date for WDT', () => {
  const base = { issueDate: '2026-12-10', deliveryDate: '2026-12-08' };
  assert.equal(rateReferenceDate({ ...base, isWdt: false }), '2026-12-08');
  assert.equal(rateReferenceDate({ ...base, isWdt: true }), '2026-12-10');
  assert.equal(rateReferenceDate({ issueDate: '2026-12-10', deliveryDate: '' }), '2026-12-10');
});

test('currency amounts', () => {
  assert.deepEqual(currencyAmounts('PLN', 500), { eur: '', pln: 500, rate: '', totalPln: 500 });
  assert.deepEqual(currencyAmounts('EUR', '1000.00', 4.2512), { eur: 1000, pln: '', rate: 4.2512, totalPln: 4251.2 });
  assert.deepEqual(currencyAmounts('EUR', 1000, null), { eur: 1000, pln: '', rate: '', totalPln: '' });
  assert.deepEqual(currencyAmounts('USD', 10, 4), { eur: '', pln: '', rate: 4, totalPln: 40 });
});

test('sale row: old columns keep their place, new ones are T..W', () => {
  const row = invoiceToSaleRow({ invoiceNumber: '1', currency: 'EUR', grossAmount: 1000, ksefNumber: 'K', _rate: 4.25 });
  assert.equal(row.length, 23);
  assert.equal(row[6], 1000);
  assert.equal(row[11], 'K');
  assert.equal(row[15], null);
  assert.deepEqual(row.slice(19), [1000, '', 4.25, 4250]);
});

test('parseCurrencyColumns refuses to reuse occupied columns', () => {
  const head = Array(19).fill('h');
  const row = Array(19).fill('x');
  assert.equal(parseCurrencyColumns([head, row]).conflict, '');
  assert.notEqual(parseCurrencyColumns([[...head, 'My notes'], row]).conflict, '');
  assert.notEqual(parseCurrencyColumns([head, [...row, 'note']]).conflict, '');
  const ok = parseCurrencyColumns([[...head, 'Kwota EUR', 'Kwota PLN', 'Kurs', 'Razem PLN'], [...row, '', 5, '', 5]]);
  assert.equal(ok.conflict, '');
  assert.equal(ok.rows[0].filled, true);
});
