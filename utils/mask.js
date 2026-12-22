// Masks personal data before it is written to logs.
function maskEmail(email) {
  const [name, domain] = String(email || '').split('@');
  if (!domain) return '***';
  return `${name.slice(0, 1)}***@${domain}`;
}

function maskMobile(mobile) {
  const s = String(mobile || '');
  return s.length <= 4 ? '****' : `${s.slice(0, 3)}******${s.slice(-2)}`;
}

const maskRecipient = (v) => (String(v || '').includes('@') ? maskEmail(v) : maskMobile(v));

module.exports = { maskEmail, maskMobile, maskRecipient };
