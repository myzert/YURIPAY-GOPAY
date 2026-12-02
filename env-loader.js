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

const currentEnvVars = Object.keys(process.env);
const missingVars = requiredVars.filter(
  (key) => !currentEnvVars.includes(key) || !process.env[key].trim(),
);

// Make sure all required variables are set
let isPassed = true;
if (missingVars.length > 0) {
  console.error(
    `[ERROR] Missing environment variables: ${missingVars.join(", ")}`,
  );
  isPassed = false;
  process.exit(1);
}

// Make sure the value of variable not same as example
if (
  process.env.API_PUBLIC_KEY === "pk_live_change_me_or_generate_in_dashboard"
) {
  console.warn("[WARN] API_PUBLIC_KEY is same as default value.");
  isPassed = false;
}
if (process.env.ADMIN_PASSWORD === "buat_password_admin_yang_sangat_kuat_123") {
  console.error(
    "[ALERT] ADMIN_PASSWORD is same as default value, please change it!",
  );
  isPassed = false;
}
if (
  process.env.SESSION_SECRET ===
  "acak_string_rahasia_sesi_minimal_32_karakter_random"
) {
  console.error(
    "[ALERT] SESSION_SECRET is same as default value, please change it!",
  );
  isPassed = false;
}

if (!isPassed) {
  console.error(
    "[ALERT] Environment variables are not set correctly, please check the logs above.",
  );
  process.exit(1);
}
