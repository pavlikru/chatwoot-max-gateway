import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer, type ServerResponse } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const secret = 'synthetic-cw-secret';
const marker = 'SYNTHETIC_PRIVATE_CONTENT_5e1a';

it.each(['idle', 'double-signal', 'pending', 'failed-and-pending', 'timeout', 'retrying'])(
  'stops an isolated real gateway safely: %s',
  async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), 'chatwoot-max-shutdown-'));
    const chatwootRequests: string[] = [];
    const maxRequests: string[] = [];
    const sentBodies: string[] = [];
    const patchBodies: string[] = [];
    let pendingReply: ServerResponse | undefined;
    let started!: () => void;
    const deliveryStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    // One loopback stub plays both Chatwoot (/api/v1/...) and the MAX Bot API.
    const stub = createHttpServer((req, res) => {
      const path = (req.url ?? '').split('?')[0];
      if (!path?.startsWith('/api/v1/')) {
        maxRequests.push(`${req.method} ${path}`);
        res.setHeader('content-type', 'application/json');
        if (path === '/me') return res.end('{"user_id":2000002,"first_name":"Bot","is_bot":true}');
        if (path === '/subscriptions') return res.end('{"subscriptions":[]}');
        if (path === '/updates') return; // long poll: hang until the gateway aborts
        if (req.method === 'POST' && path === '/messages') {
          let body = '';
          req.setEncoding('utf8');
          req.on('data', (chunk: string) => {
            body += chunk;
          });
          req.on('end', () => {
            sentBodies.push(body);
            if (body.includes('retry-this-delivery')) {
              res.statusCode = 503;
              res.end('{"code":"internal.error"}');
            } else if (body.includes('fail-this-delivery')) {
              res.statusCode = 403;
              res.end('{"code":"chat.denied","message":"SYNTHETIC_DOWNSTREAM_PRIVATE_BODY"}');
            } else {
              pendingReply = res; // hold the reply open: the delivery is in flight
              started();
            }
          });
          return;
        }
        res.statusCode = 404;
        return res.end('{}');
      }
      chatwootRequests.push(`${req.method} ${path}`);
      res.setHeader('content-type', 'application/json');
      if (req.method === 'PATCH') {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (chunk: string) => {
          body += chunk;
        });
        req.on('end', () => {
          patchBodies.push(body);
          res.end('{"id":1}');
        });
        return;
      }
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
          SHUTDOWN_TIMEOUT_MS: mode === 'timeout' ? '200' : '3000',
          MAX_TOKEN: 'synthetic-token',
          MAX_API_URL: `http://127.0.0.1:${stubAddress.port}`,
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
    const post = (id: number, text: string) => {
      const body = JSON.stringify({
        event: 'message_created',
        id,
        message_type: 'outgoing',
        content_type: 'text',
        content: `${text} ${marker}`,
        private: false,
        inbox: { id: 7 },
        conversation: { id: 12, contact_inbox: { source_id: '987654321987654' } },
      });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature =
        'sha256=' + createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
      return fetch(`http://127.0.0.1:${address.port}/chatwoot/webhook`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-chatwoot-timestamp': timestamp,
          'x-chatwoot-signature': signature,
        },
        body,
        signal: AbortSignal.timeout(2000),
      });
    };
    const delivering = mode === 'pending' || mode === 'failed-and-pending' || mode === 'timeout';
    try {
      await waitForLog('gateway listening');
      if (delivering) {
        if (mode === 'failed-and-pending')
          expect((await post(1, 'fail-this-delivery')).status).toBe(200);
        const response = await post(2, 'slow-delivery');
        expect(response.status).toBe(200);
        await deliveryStarted;
      }
      if (mode === 'retrying') {
        expect((await post(1, 'retry-this-delivery')).status).toBe(200);
        await waitForLog('MAX send failed; retrying');
      }
      child.kill('SIGTERM');
      if (mode === 'double-signal') child.kill('SIGINT');
      if (delivering) {
        await waitForLog('draining background deliveries');
        expect(child.exitCode).toBeNull();
        child.kill('SIGINT');
        if (mode !== 'timeout') {
          await post(3, 'must-not-be-accepted').then(
            (response) => expect(response.status).toBe(503),
            () => {},
          );
          expect(sentBodies.some((body) => body.includes('must-not-be-accepted'))).toBe(false);
          pendingReply?.end('{"message":{"body":{"mid":"mid.synthetic.1"}}}');
        }
      }
      expect(await exited).toEqual([mode === 'timeout' ? 1 : 0, null]);
      expect(logs.match(/"msg":"shutting down"/g)).toHaveLength(1);
      expect(logs).toContain('draining background deliveries');
      if (mode === 'timeout') {
        expect(logs).toContain('aborting outbound retries');
        expect(logs).toContain('shutdown timed out');
        expect(logs).toContain('"pendingTasks":1');
        expect(logs).not.toContain('shutdown complete');
      } else {
        expect(logs).toContain('shutdown complete');
      }
      if (mode === 'pending' || mode === 'failed-and-pending') {
        expect(logs).toContain('relayed Chatwoot -> MAX');
      }
      if (mode === 'failed-and-pending' || mode === 'retrying') {
        expect(logs).toContain('Chatwoot -> MAX delivery failed');
        expect(chatwootRequests).toEqual(['PATCH /api/v1/accounts/1/conversations/12/messages/1']);
      }
      if (mode === 'retrying') {
        // The shutdown deadline cut the retry wait short; the agent sees why.
        expect(logs).toContain('aborting outbound retries');
        expect(JSON.parse(patchBodies[0] ?? '{}')).toEqual({
          status: 'failed',
          external_error: 'Шлюз остановлен, сообщение не доставлено',
        });
      } else if (mode !== 'failed-and-pending') {
        expect(chatwootRequests).toEqual([]);
      }
      expect(logs).not.toContain(marker);
      expect(logs).not.toContain(secret);
      expect(logs).not.toContain('SYNTHETIC_DOWNSTREAM_PRIVATE_BODY');
      expect(logs).not.toContain('987654321987654');
      expect(maxRequests.slice(0, 3)).toEqual(['GET /subscriptions', 'GET /me', 'GET /updates']);
      expect(maxRequests).not.toContain('DELETE /subscriptions');
      expect(logs).toContain('MAX long polling stopped');
      expect(errors).toBe('');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
      pendingReply?.destroy();
      await new Promise<void>((resolve, reject) => {
        stub.close((error) => (error ? reject(error) : resolve()));
        stub.closeAllConnections();
      });
      await rm(directory, { recursive: true, force: true });
    }
  },
);
