import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('a longpoll start with an active webhook exits non-zero and leaves the subscription', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'chatwoot-max-refuse-'));
  const requests: string[] = [];
  const stub = createServer((req, res) => {
    requests.push(`${req.method} ${(req.url ?? '').split('?')[0]}`);
    res.setHeader('content-type', 'application/json');
    res.end('{"subscriptions":[{"url":"https://prod.example.invalid/max/webhook"}]}');
  });
  stub.listen(0, '127.0.0.1');
  await once(stub, 'listening');
  const address = stub.address();
  if (!address || typeof address === 'string') throw new Error('missing stub port');
  const child = spawn(
    process.execPath,
    [
      '--import',
      import.meta.resolve('tsx'),
      fileURLToPath(new URL('../src/index.ts', import.meta.url)),
    ],
    {
      cwd: directory, // no .env here
      env: {
        NODE_ENV: 'test',
        MAX_MODE: 'longpoll',
        MAX_TOKEN: 'synthetic-token',
        MAX_API_URL: `http://127.0.0.1:${address.port}`,
        CHATWOOT_URL: 'http://127.0.0.1:9',
        CHATWOOT_ACCOUNT_ID: '1',
        CHATWOOT_INBOX_ID: '7',
        CHATWOOT_TOKEN: 'synthetic-token',
        CHATWOOT_WEBHOOK_SECRET: 'synthetic-secret',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let logs = '';
  child.stdout.on('data', (c) => (logs += String(c)));
  try {
    const [code] = await once(child, 'close');
    expect(code).toBe(1);
    expect(requests).toEqual(['GET /subscriptions']);
    expect(logs).toContain('active webhook subscription');
    expect(logs).toContain('prod.example.invalid');
    expect(logs).not.toContain('gateway listening');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    stub.close();
    await rm(directory, { recursive: true, force: true });
  }
});
