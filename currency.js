const axios = require('axios');

const NBP_URL = 'https://api.nbp.pl/api/exchangerates/rates/a';

function shiftDays(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

// The rate must come from the last working day BEFORE this date.
// WDT (0% intra-EU supply): tax point follows the invoice, so the issue date.
// Otherwise: the earlier of the issue date and the delivery date.
function rateReferenceDate({ issueDate, deliveryDate, isWdt }) {
  if (isWdt || !/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate || '')) return issueDate;
  return deliveryDate < issueDate ? deliveryDate : issueDate;
}

// Average NBP rate (table A) from the last publication before refDate.
async function fetchNbpRate(currency, refDate, httpGet = axios.get) {
  const url = `${NBP_URL}/${currency.toLowerCase()}/${shiftDays(refDate, -10)}/${shiftDays(refDate, -1)}/`;
  const res = await httpGet(url, { params: { format: 'json' }, timeout: 15000 });
  const rates = res.data?.rates || [];
  if (!rates.length) throw new Error(`NBP returned no ${currency} rate before ${refDate}`);
  return rates[rates.length - 1].mid;
}

// data = result of parseInvoice(). Returns { rate, source }.
async function resolveRate(data, httpGet) {
  if (data.currency === 'PLN') return { rate: null, source: null };
  if (data.exchangeRates.length === 1) return { rate: data.exchangeRates[0], source: 'invoice' };
  if (data.exchangeRates.length > 1) {
    throw new Error(`several exchange rates on one invoice: ${data.exchangeRates.join(', ')}`);
  }
  const rate = await fetchNbpRate(data.currency, rateReferenceDate(data), httpGet);
  return { rate, source: 'NBP' };
}

// Values for the four currency columns. A blank total means "rate unknown".
function currencyAmounts(currency, gross, rate) {
  const blank = gross === '' || gross === null || gross === undefined || !Number.isFinite(Number(gross));
  if (blank || !currency) return { eur: '', pln: '', rate: '', totalPln: '' };
  const amount = Number(gross);
  if (currency === 'PLN') return { eur: '', pln: amount, rate: '', totalPln: amount };
  return {
    eur: currency === 'EUR' ? amount : '',
    pln: '',
    rate: rate || '',
    totalPln: rate ? round2(amount * rate) : '',
  };
}

module.exports = { rateReferenceDate, fetchNbpRate, resolveRate, currencyAmounts };
