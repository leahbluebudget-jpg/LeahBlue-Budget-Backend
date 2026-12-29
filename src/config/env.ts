import dotenv from 'dotenv';

dotenv.config();

const DEFAULT_PRIMARY_FRONTEND_URL = 'https://moneyflow360.com';

const DEFAULT_ALLOWED_ORIGINS = [
  'https://moneyflow360.com',
  'https://www.moneyflow360.com',
  'http://localhost:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

export function normalizeOrigin(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export function parseOriginList(...rawValues: Array<string | undefined>): string[] {
  return Array.from(
    new Set(
      rawValues
        .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
        .flatMap((value) => value.split(','))
        .map(normalizeOrigin)
        .filter(Boolean),
    ),
  );
}

/**
 * Returns a single clean primary frontend URL (trailing slashes stripped) for email links.
 * Guards against accidentally passing a comma-separated list in FRONTEND_URL.
 */
export function getPrimaryFrontendUrl(): string {
  const raw = process.env.FRONTEND_URL;
  if (raw && raw.trim()) {
    const firstUrl = raw
      .split(',')
      .map(normalizeOrigin)
      .find(Boolean);
    if (firstUrl) {
      return firstUrl;
    }
  }
  return DEFAULT_PRIMARY_FRONTEND_URL;
}

/**
 * Builds the deduplicated list of allowed CORS origins from defaults plus
 * comma-separated env variables (ALLOWED_ORIGINS, CORS_ORIGIN, FRONTEND_URL).
 */
export function getAllowedOrigins(): string[] {
  return parseOriginList(
    ...DEFAULT_ALLOWED_ORIGINS,
    process.env.ALLOWED_ORIGINS,
    process.env.CORS_ORIGIN,
    process.env.FRONTEND_URL,
  );
}

/**
 * Returns the configured sender email address, supporting both EMAIL_FROM and RESEND_FROM_EMAIL.
 */
export function getEmailFrom(): string {
  const configured = process.env.EMAIL_FROM || process.env.RESEND_FROM_EMAIL;
  if (configured && configured.trim()) {
    return configured.trim();
  }
  return 'MoneyFlow 360 <noreply@moneyflow360.com>';
}

/**
 * Returns the optional comma-separated list of allowed Stan Store product names/IDs
 * (lowercased). Empty array means all products routed to the webhook are accepted.
 */
export function getStanAllowedProducts(): string[] {
  const raw = process.env.STAN_ALLOWED_PRODUCTS;
  if (!raw || !raw.trim()) return [];
  return raw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

export const env = {
  port: Number(process.env.PORT) || 5000,
  nodeEnv: process.env.NODE_ENV || 'development',
  mongodbUri: process.env.MONGODB_URI || '',
  frontendUrl: getPrimaryFrontendUrl(),
  allowedOrigins: getAllowedOrigins(),
  corsOrigin: process.env.CORS_ORIGIN || '',
  jwtSecret: process.env.JWT_SECRET || '',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  resendApiKey: process.env.RESEND_API_KEY || '',
  emailFrom: getEmailFrom(),
  resendFromEmail: getEmailFrom(),
  stanAllowedProducts: getStanAllowedProducts(),
};

