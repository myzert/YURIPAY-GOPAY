require("dotenv").config();

const requiredVars = [
  "DASHBOARD_PORT",
  "PAYMENT_PORT",
  "PAYMENT_BASE_URL",
  "DASHBOARD_BASE_URL",
  "PAYMENT_ROOT_REDIRECT_URL",

  "STORE_NAME",
  "APP_NAME",
  "STORE_WEBSITE_URL",
  "DEFAULT_SUCCESS_THEME",

  "API_PUBLIC_KEY",
  "API_SECRET_KEY",
  "API_KEY",

  "ADMIN_EMAIL",
  "ADMIN_PASSWORD",
  "SESSION_SECRET",

  "QRIS_STATIC",
  "MIN_NOMINAL",
  "TRANSACTION_TIMEOUT_MINUTES",
];

const DISALLOWED_VALUES = {
  API_PUBLIC_KEY: new Set([
    "pk_live_change_me_or_generate_in_dashboard",
  ]),
  API_SECRET_KEY: new Set([
    "sk_live_change_me_or_generate_in_dashboard",
    "yuripay_live_key_9981248712",
    "YOUR_GOPAY_API_KEY",
  ]),
  API_KEY: new Set([
    "sk_live_change_me_or_generate_in_dashboard",
    "yuripay_live_key_9981248712",
    "YOUR_GOPAY_API_KEY",
  ]),
  ADMIN_PASSWORD: new Set([
    "buat_password_admin_yang_sangat_kuat_123",
    "admin#yuripay2026",
    "adminstore123",
    "admin",
    "password",
    "123456",
    "12345678",
  ]),
  SESSION_SECRET: new Set([
    "acak_string_rahasia_sesi_minimal_32_karakter_random",
    "yuripay_session_secret_2026",
    "super_secret_gopay_merchant_key_892374",
  ]),
};

const MIN_LENGTHS = {
  API_PUBLIC_KEY: 16,
  API_SECRET_KEY: 16,
  API_KEY: 16,
  ADMIN_PASSWORD: 8,
  SESSION_SECRET: 32,
};

function validateEnv(env = process.env) {
  const missingVars = requiredVars.filter(
    (key) => !Object.prototype.hasOwnProperty.call(env, key) || !String(env[key] ?? "").trim(),
  );

  if (missingVars.length > 0) {
    return {
      ok: false,
      errors: [`[ERROR] Missing environment variables: ${missingVars.join(", ")}`],
    };
  }

  const errors = [];

  for (const [key, disallowed] of Object.entries(DISALLOWED_VALUES)) {
    const val = String(env[key] ?? "").trim();
    if (disallowed.has(val)) {
      errors.push(`[ALERT] ${key} is using an insecure default/example value, please change it!`);
      continue;
    }
    const minLen = MIN_LENGTHS[key];
    if (minLen && val.length < minLen) {
      errors.push(`[ALERT] ${key} is too weak (minimum ${minLen} characters required)!`);
    }
  }

  if (errors.length > 0) {
    errors.push("[ALERT] Environment variables are not set correctly, please check the logs above.");
    return { ok: false, errors };
  }

  return { ok: true, errors: [] };
}

const result = validateEnv(process.env);
if (!result.ok) {
  for (const msg of result.errors) {
    console.error(msg);
  }
  process.exit(1);
}

module.exports = {
  requiredVars,
  DISALLOWED_VALUES,
  MIN_LENGTHS,
  validateEnv,
};
