import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const secret = 'synthetic-cw-secret';
const marker = 'SYNTHETIC_PRIVATE_CONTENT_5e1a';

// Pending/failed-delivery and timeout cases need a real outbound pipeline; they return with it.
it.each(['idle', 'webhook-accepted', 'double-signal'])(
  'stops an isolated real gateway safely: %s',
  async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), 'chatwoot-max-shutdown-'));
    const chatwootRequests: string[] = [];
    const stub = createHttpServer((req, res) => {
      chatwootRequests.push(`${req.method} ${req.url}`);
      res.statusCode = 404;
      res.end('{}');
    });
    stub.listen(0, '127.0.0.1');
    await once(stub, 'listening');
    const stubAddress = stub.address();
    if (!stubAddress || typeof stubAddress === 'string') throw new Error('missing stub port');
    const reservation = createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const address = reservation.address();
    if (!address || typeof address === 'string') throw new Error('missing test port');
    await new Promise<void>((resolve, reject) =>
      reservation.close((error) => (error ? reject(error) : resolve())),
    );

    // Only loopback stubs, an empty cwd and synthetic env; no live dotenv/Redis/MAX requests.
    const child = spawn(
      process.execPath,
      [
        '--import',
        import.meta.resolve('tsx'),
        fileURLToPath(new URL('../src/index.ts', import.meta.url)),
      ],
      {
        cwd: directory,
        env: {
          NODE_ENV: 'test',
          PORT: String(address.port),
          LOG_LEVEL: 'info',
          MAX_MODE: 'longpoll',
          SHUTDOWN_TIMEOUT_MS: '3000',
          MAX_TOKEN: 'synthetic-token',
          CHATWOOT_URL: `http://127.0.0.1:${stubAddress.port}`,
          CHATWOOT_ACCOUNT_ID: '1',
          CHATWOOT_INBOX_ID: '7',
          CHATWOOT_TOKEN: 'synthetic-token',
          CHATWOOT_WEBHOOK_SECRET: secret,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const exited = once(child, 'close');
    let logs = '';
    let errors = '';
    child.stdout.on('data', (chunk) => {
      logs += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      errors += String(chunk);
    });
    const waitForLog = (text: string): Promise<void> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(`missing log: ${text}`));
        }, 5000);
        const cleanup = (): void => {
          clearTimeout(timer);
          child.stdout.off('data', check);
          child.off('exit', earlyExit);
        };
        const check = (): void => {
          if (logs.includes(text)) {
            cleanup();
            resolve();
          }
        };
        const earlyExit = (): void => {
          cleanup();
          reject(new Error('gateway exited before expected log'));
        };
        child.stdout.on('data', check);
        child.once('exit', earlyExit);
        check();
      });
    try {
      await waitForLog('gateway listening');
      if (mode === 'webhook-accepted') {
        const body = JSON.stringify({ event: 'message_created', content: marker });
        const timestamp = '1700000000';
        const signature =
          'sha256=' + createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
        const res = await fetch(`http://127.0.0.1:${address.port}/chatwoot/webhook`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-chatwoot-timestamp': timestamp,
            'x-chatwoot-signature': signature,
          },
          body,
          signal: AbortSignal.timeout(2000),
        });
        expect(res.status).toBe(200);
        await waitForLog('outbound delivery is not implemented yet');
      }
      child.kill('SIGTERM');
      if (mode === 'double-signal') child.kill('SIGINT');
      expect(await exited).toEqual([0, null]);
      expect(logs.match(/"msg":"shutting down"/g)).toHaveLength(1);
      expect(logs).toContain('draining background deliveries');
      expect(logs).toContain('shutdown complete');
      if (mode === 'webhook-accepted') expect(logs).toContain('"level":40');
      expect(logs).not.toContain(marker);
      expect(logs).not.toContain(secret);
      expect(chatwootRequests).toEqual([]);
      expect(errors).toBe('');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
      await new Promise<void>((resolve, reject) => {
        stub.close((error) => (error ? reject(error) : resolve()));
        stub.closeAllConnections();
      });
      await rm(directory, { recursive: true, force: true });
    }
  },
);
