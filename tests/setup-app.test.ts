import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { setupApp } from '../src/plugins/github/setup-app.ts';
import { tmp } from './kit.ts';

describe('setupApp', () => {
  it('creates the App from the manifest and saves its id and key 0600', async () => {
    const dir = tmp('config');
    const exchanged: string[] = [];
    const fetch = (async (url: string, init?: RequestInit) => {
      exchanged.push(`${init?.method} ${url}`);
      return Response.json({
        id: 7,
        slug: 'agentgraph-acme',
        pem: '-----BEGIN RSA PRIVATE KEY-----\nsecret\n-----END RSA PRIVATE KEY-----\n',
        html_url: 'https://github.com/apps/agentgraph-acme',
        client_secret: 'not kept',
      });
    }) as typeof globalThis.fetch;
    const logged: string[] = [];
    let base = '';
    let ready = () => {};
    const started = new Promise<void>(resolve => (ready = resolve));
    const finished = setupApp({
      dir,
      port: 0,
      fetch,
      log: line => logged.push(line),
      listening: url => ((base = url), ready()),
    });
    await started;

    const page = await (await globalThis.fetch(`${base}/`)).text();
    const state = /\?state=([\w-]+)/.exec(page)?.[1];
    const sent = JSON.parse(/value="([^"]+)"/.exec(page)![1]!.replace(/&quot;/g, '"'));
    expect(sent).toMatchObject({
      public: false,
      redirect_url: `${base}/created`,
      default_permissions: { contents: 'write', pull_requests: 'write', issues: 'write', metadata: 'read' },
      default_events: [],
    });
    expect(sent).not.toHaveProperty('hook_attributes');
    expect(page).toContain('action="https://github.com/settings/apps/new?state=');

    expect((await globalThis.fetch(`${base}/created?code=c1&state=wrong`)).status).toBe(400);
    const created = await globalThis.fetch(`${base}/created?code=c1&state=${state}`, { redirect: 'manual' });
    expect(created.headers.get('location')).toBe('https://github.com/apps/agentgraph-acme/installations/new');
    expect(exchanged).toEqual(['POST https://api.github.com/app-manifests/c1/conversions']);

    const env = await finished;
    const home = join(dir, 'agentgraph-acme');
    expect(env).toBe(join(home, 'app.env'));
    expect(readFileSync(env, 'utf8')).toBe(`AGENTGRAPH_APP_ID=7\nAGENTGRAPH_APP_KEY_FILE=${join(home, 'key.pem')}\n`);
    expect(statSync(join(home, 'key.pem')).mode & 0o777).toBe(0o600);
    expect(statSync(env).mode & 0o777).toBe(0o600);
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(home, 'key.pem'), 'utf8')).toContain('secret');
    expect(logged.join('\n')).not.toContain('secret');
  });

  const createWithKeyStore = async (
    saveKey: (slug: string, pem: string) => Promise<{ file: string; start: string }>
  ) => {
    const dir = tmp('config');
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nFAKE-canary\n-----END RSA PRIVATE KEY-----\n';
    const fetch = (async () =>
      Response.json({ id: 7, slug: 'acme', pem, html_url: 'https://github.com/apps/acme' })) as typeof globalThis.fetch;
    const logged: string[] = [];
    let base = '';
    let ready = () => {};
    const started = new Promise<void>(resolve => (ready = resolve));
    const finished = setupApp({
      dir,
      port: 0,
      fetch,
      saveKey,
      log: line => logged.push(line),
      listening: url => ((base = url), ready()),
    });
    await started;
    const state = /\?state=([\w-]+)/.exec(await (await globalThis.fetch(`${base}/`)).text())?.[1];
    await globalThis.fetch(`${base}/created?code=c1&state=${state}`, { redirect: 'manual' });
    const env = await finished;
    return { home: join(dir, 'acme'), env: readFileSync(env, 'utf8'), logged: logged.join('\n'), pem };
  };

  it('keeps the key in the store it is given and writes no key file', async () => {
    const kept: string[] = [];
    const { home, env, logged, pem } = await createWithKeyStore(async (slug, pem) => {
      kept.push(`${slug}:${pem}`);
      return { file: '/dev/fd/3', start: '3< <(read-key)' };
    });
    expect(kept).toEqual([`acme:${pem}`]);
    expect(env).toBe('AGENTGRAPH_APP_ID=7\nAGENTGRAPH_APP_KEY_FILE=/dev/fd/3\n');
    expect(existsSync(join(home, 'key.pem'))).toBe(false);
    expect(logged).toContain('3< <(read-key)');
    expect(logged).not.toContain('FAKE-canary');
  });

  it('falls back to a 0600 file when the store refuses the key', async () => {
    const { home, env } = await createWithKeyStore(async () => {
      throw new Error('locked');
    });
    expect(env).toBe(`AGENTGRAPH_APP_ID=7\nAGENTGRAPH_APP_KEY_FILE=${join(home, 'key.pem')}\n`);
    expect(statSync(join(home, 'key.pem')).mode & 0o777).toBe(0o600);
  });

  it('asks for webhook deliveries and saves the webhook secret 0600', async () => {
    const dir = tmp('config');
    const fetch = (async () =>
      Response.json({
        id: 7,
        slug: 'acme',
        pem: 'pem',
        html_url: 'https://github.com/apps/acme',
        webhook_secret: 'FAKE-hook-canary',
      })) as typeof globalThis.fetch;
    const logged: string[] = [];
    let base = '';
    let ready = () => {};
    const started = new Promise<void>(resolve => (ready = resolve));
    const finished = setupApp({
      dir,
      port: 0,
      fetch,
      webhookUrl: 'https://hooks.example.org/github',
      log: line => logged.push(line),
      listening: url => ((base = url), ready()),
    });
    await started;
    const page = await (await globalThis.fetch(`${base}/`)).text();
    const sent = JSON.parse(/value="([^"]+)"/.exec(page)![1]!.replace(/&quot;/g, '"'));
    const state = /\?state=([\w-]+)/.exec(page)?.[1];
    await globalThis.fetch(`${base}/created?code=c1&state=${state}`, { redirect: 'manual' });
    const env = readFileSync(await finished, 'utf8');
    const home = join(dir, 'acme');
    expect([
      sent.hook_attributes,
      sent.default_events,
      env,
      readFileSync(join(home, 'webhook-secret'), 'utf8'),
      statSync(join(home, 'webhook-secret')).mode & 0o777,
      logged.join('\n').includes('FAKE-hook-canary'),
    ]).toEqual([
      { url: 'https://hooks.example.org/github', active: true },
      ['issues', 'issue_comment', 'pull_request', 'pull_request_review', 'pull_request_review_comment', 'push'],
      `AGENTGRAPH_APP_ID=7\nAGENTGRAPH_APP_KEY_FILE=${join(home, 'key.pem')}\nAGENTGRAPH_APP_WEBHOOK_SECRET_FILE=${join(home, 'webhook-secret')}\n`,
      'FAKE-hook-canary',
      0o600,
      false,
    ]);
  });

  it.each([
    ['http://hooks.example.org/github', 'needs an https URL'],
    ['hooks.example.org/github', 'needs an https URL'],
    ['https://smee.io/abc', 'smee.io relays every delivery'],
    ['https://eu.smee.io/abc', 'smee.io relays every delivery'],
  ])('refuses the webhook URL %s before starting', async (webhookUrl, why) => {
    const listening: string[] = [];
    await expect(
      setupApp({ dir: tmp('config'), port: 0, webhookUrl, listening: url => void listening.push(url) })
    ).rejects.toThrow(why);
    expect(listening).toEqual([]);
  });
});
