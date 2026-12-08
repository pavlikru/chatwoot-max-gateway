/**
 * Remove the bot's MAX webhook subscriptions — the only way the gateway ever removes one (D4).
 *
 *   npm run max:unsubscribe            # remove every subscription of the bot
 *   npm run max:unsubscribe -- <url>   # remove only this URL
 *
 * Reads only MAX_* variables; prints hostnames only.
 */
import { config as loadDotenv } from 'dotenv';
import { pino } from 'pino';
import { createMaxClient } from '../src/max/client.js';
import { hostOf } from '../src/max/updates.js';

loadDotenv({ quiet: true });

async function main(): Promise<void> {
  const token = process.env.MAX_TOKEN?.trim();
  if (!token) throw new Error('MAX_TOKEN is not set');
  const apiUrl = process.env.MAX_API_URL?.trim() || 'https://platform-api2.max.ru';
  const only = process.argv[2];

  const client = createMaxClient({ apiUrl, token, logger: pino({ level: 'warn' }) });
  try {
    const subs = await client.getSubscriptions();
    const targets = subs.filter((s) => !only || s.url === only);
    if (targets.length === 0) {
      console.log(only ? 'no subscription with this URL' : 'no subscriptions');
      return;
    }
    for (const s of targets) {
      await client.unsubscribe(s.url);
      console.log(`removed: ${hostOf(s.url)}`);
    }
  } finally {
    await client.close();
  }
}

main().catch((err: unknown) => {
  console.error(`max:unsubscribe failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
