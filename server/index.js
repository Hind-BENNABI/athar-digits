import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

// Load .env before importing the Supabase client.
try {
  process.loadEnvFile(path.join(root, '.env'));
} catch {
  // Environment variables may already be configured by the hosting provider.
}

const env = process.env;

const adminToken = env.ADMIN_TOKEN || '';

if (
  env.NODE_ENV === 'production' &&
  (adminToken.length < 24 || adminToken.startsWith('change-me'))
) {
  console.error('Refusing to start: set a secure ADMIN_TOKEN.');
  process.exit(1);
}

if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY.');
  process.exit(1);
}

const { createApp } = await import('./app.js');

const app = createApp({
  adminToken: adminToken || crypto.randomUUID(),
  distDir: path.join(root, 'dist'),
  trustProxy: env.TRUST_PROXY === '1'
});

const port = Number(env.PORT) || 3000;

const server = app.listen(port, () => {
  console.log(`ATHAR listening on http://0.0.0.0:${port}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
  });
}