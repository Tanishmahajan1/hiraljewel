import 'dotenv/config';

const env = process.env;

export const PORT = Number(env.PORT || 5000);

// Anything running on Netlify (production, deploy previews, branch deploys) is treated as a
// deployed environment. `netlify dev` and `node server/src/index.js` are local development.
export const IS_DEPLOYED = env.NETLIFY_DEV !== 'true' && (
  env.NODE_ENV === 'production' || Boolean(env.AWS_LAMBDA_FUNCTION_NAME) || Boolean(env.CONTEXT) || env.NETLIFY === 'true'
);

const DEV_ADMIN_USERNAME = 'admin';
const DEV_ADMIN_PASSWORD = 'admin123';

export const ADMIN_USERNAME = (env.ADMIN_USERNAME || DEV_ADMIN_USERNAME).trim();
// Only used to create the first admin account on an empty database.
export const ADMIN_PASSWORD = env.ADMIN_PASSWORD || (IS_DEPLOYED ? '' : DEV_ADMIN_PASSWORD);

// Passwords that are published in this repo or are trivially guessable. Logging in with one of
// these forces a password change before the dashboard can be used.
const KNOWN_WEAK_PASSWORDS = new Set([
  'admin', 'admin123', 'admin@123', 'password', 'password123', 'hiral.jewels@123', 'hiral@123', 'hiraljewels', '12345678', '123456789', '1234567890'
]);

export const PASSWORD_MIN_LENGTH = 10;

/** Returns a list of problems with a proposed password (empty when acceptable). */
export function passwordProblems(password, username = '') {
  const p = String(password || '');
  const problems = [];
  if (p.length < PASSWORD_MIN_LENGTH) problems.push(`Use at least ${PASSWORD_MIN_LENGTH} characters.`);
  if (p.length > 128) problems.push('Use at most 128 characters.');
  if (!/[A-Za-z]/.test(p) || !/[^A-Za-z]/.test(p)) problems.push('Mix letters with numbers or symbols.');
  if (KNOWN_WEAK_PASSWORDS.has(p.toLowerCase())) problems.push('This password is too common.');
  if (username && p.toLowerCase().includes(String(username).toLowerCase())) problems.push('Do not include the username.');
  return problems;
}

export const isWeakPassword = (password, username) => passwordProblems(password, username).length > 0;

export const ALLOWED_ORIGINS = String(env.ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);

/**
 * Checks the environment. `errors` block features that would otherwise run insecurely;
 * `warnings` are misconfigurations that degrade a feature but are safe.
 */
export function validateConfig() {
  const errors = [], warnings = [];
  if (IS_DEPLOYED) {
    if (!env.ADMIN_PASSWORD) {
      warnings.push('ADMIN_PASSWORD is not set. It is only needed to create the first admin on an empty database.');
    } else if (isWeakPassword(env.ADMIN_PASSWORD, ADMIN_USERNAME)) {
      errors.push(`ADMIN_PASSWORD is too weak: ${passwordProblems(env.ADMIN_PASSWORD, ADMIN_USERNAME).join(' ')}`);
    }
    if (!env.ADMIN_USERNAME) warnings.push('ADMIN_USERNAME is not set; the first admin would be created as "admin".');
  }
  const smtp = ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS'].filter(k => env[k]);
  if (smtp.length && smtp.length < 3) warnings.push('SMTP is partially configured (SMTP_HOST, SMTP_USER and SMTP_PASS are all required); bag emails will not be sent.');
  if (env.SMTP_PORT && !Number.isInteger(Number(env.SMTP_PORT))) warnings.push('SMTP_PORT is not a number.');
  const twilio = ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER'].filter(k => env[k]);
  if (twilio.length && twilio.length < 3) warnings.push('Twilio is partially configured; SMS alerts will not be sent.');
  for (const origin of ALLOWED_ORIGINS) {
    try { new URL(origin); } catch { warnings.push(`ALLOWED_ORIGINS contains an invalid origin: ${origin}`); }
  }
  return { errors, warnings };
}

export const CONFIG_STATUS = validateConfig();
for (const w of CONFIG_STATUS.warnings) console.warn(`[config] ${w}`);
for (const e of CONFIG_STATUS.errors) console.error(`[config] ${e}`);
