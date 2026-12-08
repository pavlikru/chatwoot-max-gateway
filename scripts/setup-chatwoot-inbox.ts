/**
 * Helper: create a Chatwoot API inbox for MAX and print its id.
 *
 * Usage:
 *   INBOX_NAME="MAX" INBOX_WEBHOOK_URL="https://gw.example.com/chatwoot/webhook" \
 *     npm run setup:inbox
 *
 * Or positionally:
 *   npm run setup:inbox -- "MAX" "https://gw.example.com/chatwoot/webhook"
 *
 * Requires only CHATWOOT_URL, CHATWOOT_ACCOUNT_ID and CHATWOOT_TOKEN in the env or `.env`
 * (not the full config: the inbox id and the webhook secret do not exist yet).
 */
import { config as loadDotenv } from 'dotenv';

interface CreatedInbox {
  id?: number;
  name?: string;
  inbox_identifier?: string;
}

async function main(): Promise<void> {
  loadDotenv({ quiet: true });
  const need = (name: string): string => {
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`${name} is not set`);
    return value;
  };
  const chatwootUrl = need('CHATWOOT_URL').replace(/\/+$/, '');
  const publicUrl = process.env.PUBLIC_URL?.trim().replace(/\/+$/, '');
  const name = process.env.INBOX_NAME ?? process.argv[2] ?? 'MAX';
  const webhookUrl =
    process.env.INBOX_WEBHOOK_URL ??
    process.argv[3] ??
    (publicUrl ? `${publicUrl}/chatwoot/webhook` : '');

  const url = `${chatwootUrl}/api/v1/accounts/${need('CHATWOOT_ACCOUNT_ID')}/inboxes`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'api-access-token': need('CHATWOOT_TOKEN') },
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({ name, channel: { type: 'api', webhook_url: webhookUrl } }),
  });

  if (!res.ok) {
    console.error(`Failed to create inbox: ${res.status} ${await res.text()}`);
    process.exit(1);
  }

  const inbox = (await res.json()) as CreatedInbox;
  console.log('Inbox created:');
  console.log(JSON.stringify(inbox, null, 2));
  console.log(`\nNext: set CHATWOOT_INBOX_ID=${inbox.id} in your .env`);
  console.log('      and CHATWOOT_WEBHOOK_SECRET to the "secret" field printed above.');
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
