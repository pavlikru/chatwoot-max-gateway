/**
 * Live smoke check of the MAX client (M2) with the real bot token from `.env`.
 *
 *   npm run max:check
 *
 * Prints only non-secret facts: bot identity, subscription hostnames, and whether the
 * Минцифры root is trusted by the MAX client but NOT by the global fetch (D3).
 * Reads only MAX_* variables, so it works before Chatwoot settings are filled in.
 */
import { config as loadDotenv } from 'dotenv';
import { pino } from 'pino';
import { createMaxClient } from '../src/max/client.js';

loadDotenv({ quiet: true });

async function main(): Promise<number> {
  const token = process.env.MAX_TOKEN?.trim();
  if (!token) throw new Error('MAX_TOKEN is not set');
  const apiUrl = (process.env.MAX_API_URL?.trim() || 'https://platform-api2.max.ru').replace(
    /\/+$/,
    '',
  );

  const client = createMaxClient({ apiUrl, token, logger: pino({ level: 'warn' }) });
  try {
    const me = await client.getMe();
    console.log(`bot user_id: ${me.user_id}`);
    console.log(`bot name: ${me.name ?? me.first_name ?? '(none)'}`);
    console.log(`bot username: ${me.username ?? '(none)'}`);
    console.log(`bot is_bot: ${String(me.is_bot)}`);

    const subs = await client.getSubscriptions();
    console.log(`subscriptions: ${subs.length}`);
    for (const s of subs) console.log(`  - ${new URL(s.url).hostname}`);
  } finally {
    await client.close();
  }

  // D3: the default trust store must reject the MAX certificate chain.
  try {
    const res = await fetch(`${apiUrl}/me`, { signal: AbortSignal.timeout(10_000) });
    console.error(`!!! FAIL: global fetch trusted the MAX host (HTTP ${res.status})`);
    return 1;
  } catch (err) {
    const code = (err as { cause?: { code?: unknown } }).cause?.code;
    if (typeof code === 'string' && /CERT|ISSUER|SIGNATURE/.test(code)) {
      console.log(`global fetch does not trust MAX root: OK (${code})`);
      return 0;
    }
    console.error(`!!! FAIL: global fetch failed for a non-certificate reason: ${String(code)}`);
    return 1;
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`max:check failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
