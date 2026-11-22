import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from '../src/api.js';
import { deviceName, maskEmail, platformName } from '../src/commands/account.js';
import { maskToken, writeCredentials } from '../src/config.js';
import { run } from '../src/main.js';
import { matchServer } from '../src/resolve.js';
import { olderThan } from '../src/version.js';

const server = (name: string, identifier: string): Server => ({
  id: `${identifier}-id`,
  identifier,
  name,
  description: '',
  state: 'installed',
  memory: 512,
  disk: 2048,
  cpuLimit: 50,
  ownerId: 'owner',
});

describe('server matching', () => {
  const list = [
    server('bot-testowy', 'b68f3c45-1111'),
    server('Muzyka', '766e0878-2222'),
    server('muzyka-dev', '766e9999-3333'),
  ];

  it('prefers an exact name or identifier', () => {
    expect(matchServer(list, 'muzyka').map((s) => s.name)).toEqual(['Muzyka']);
    expect(matchServer(list, 'b68f3c45-1111').map((s) => s.name)).toEqual(['bot-testowy']);
  });

  it('accepts the first characters of the identifier', () => {
    expect(matchServer(list, 'b68f').map((s) => s.name)).toEqual(['bot-testowy']);
    expect(matchServer(list, '766e')).toHaveLength(2);
  });

  it('falls back to part of the name', () => {
    expect(matchServer(list, 'test').map((s) => s.name)).toEqual(['bot-testowy']);
    expect(matchServer(list, 'nic')).toEqual([]);
  });
});

describe('helpers', () => {
  it('masks e-mail and token', () => {
    expect(maskEmail('mateusz@gmail.com')).toBe('m***@gmail.com');
    expect(maskToken('hgp_abcdefghijklmnop')).toBe('hgp_abcdef…');
  });

  it('makes a device name the API accepts', () => {
    expect(deviceName('DESKTOP-AB12')).toBe('DESKTOP-AB12');
    expect(deviceName('mój/komputer#1')).toBe('mój-komputer-1');
    expect(deviceName('###')).toBe('Komputer');
    expect(deviceName('x'.repeat(100))).toHaveLength(64);
  });

  it('names the platform like the download files', () => {
    expect(platformName()).toMatch(/^(windows|darwin|linux)-/);
  });

  it('compares versions', () => {
    expect(olderThan('0.1.0', '0.2.0')).toBe(true);
    expect(olderThan('0.10.0', '0.9.9')).toBe(false);
    expect(olderThan('1.0.0', '1.0.0')).toBe(false);
  });
});

describe('commands', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hg-test-'));
    process.env.HG_CONFIG_DIR = dir;
    delete process.env.HG_TOKEN;
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete process.env.HG_CONFIG_DIR;
  });

  it('uses the documented exit codes', async () => {
    expect(await run(['--version'])).toBe(0);
    expect(await run([])).toBe(2);
    expect(await run(['nope'])).toBe(2);
    expect(await run(['servers', '--unknown'])).toBe(2);
    expect(await run(['servers'])).toBe(3);
  });

  it('stores the token for the owner only and sends it as a bearer', async () => {
    await writeCredentials({ token: 'hgp_secret-token-value', apiUrl: 'https://api.test' });
    const file = join(dir, 'credentials.json');
    expect(JSON.parse(await readFile(file, 'utf8')).token).toBe('hgp_secret-token-value');
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);

    const fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ servers: [], nextCursor: null }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetch);
    expect(await run(['servers', '--json'])).toBe(0);
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.test/v1/servers?limit=100');
    expect((init.headers as Record<string, string>).authorization).toBe(
      'Bearer hgp_secret-token-value',
    );
    expect((init.headers as Record<string, string>)['user-agent']).toMatch(/^hypergrid-cli\//);
  });

  it('refuses to run when the API needs a newer CLI', async () => {
    await writeCredentials({ token: 'hgp_x', apiUrl: 'https://api.test' });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response('{}', { status: 200, headers: { 'x-hg-min-cli': '9.0.0' } }),
        ),
    );
    expect(await run(['servers'])).toBe(1);
  });

  it('maps a revoked token to "log in again"', async () => {
    await writeCredentials({ token: 'hgp_x', apiUrl: 'https://api.test' });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'This token was revoked' } }),
          {
            status: 401,
          },
        ),
      ),
    );
    expect(await run(['servers'])).toBe(3);
  });
});
