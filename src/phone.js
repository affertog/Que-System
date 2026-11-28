const { parsePhoneNumberFromString } = require('libphonenumber-js/max');

const DEFAULT_COUNTRY = process.env.DEFAULT_COUNTRY || 'SG';

// Returns E.164 string or null. Numbers without a leading + are read as DEFAULT_COUNTRY (Singapore).
function normalizePhone(raw) {
  if (!raw) return null;
  let s = String(raw).trim().replace(/[\s\-().]/g, '');
  if (s.startsWith('00')) s = '+' + s.slice(2);
  const p = parsePhoneNumberFromString(s, s.startsWith('+') ? undefined : DEFAULT_COUNTRY);
  if (!p || !p.isValid()) return null;
  const type = p.getType();
  // Reject landlines where we can tell (SMS would fail). Unknown types are allowed.
  if (type === 'FIXED_LINE' || type === 'PREMIUM_RATE' || type === 'TOLL_FREE') return null;
  return p.number;
}

module.exports = { normalizePhone, DEFAULT_COUNTRY };
