import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findLink, type ConnectLink } from '../src/commands/connect.js';
import { cellText, describeResult, findDatabase, type Database } from '../src/commands/database.js';
import { writeCredentials } from '../src/config.js';
import { run } from '../src/main.js';

const database = (label: string, id: string): Database => ({
  id,
  label,
  name: `s1_${label}`,
  host: 'db.local',
  port: 5432,
  sizeLimitMb: 512,
  sizeBytes: 0,
  readOnly: false,
  links: [],
});

describe('hg db helpers', () => {
  const list = [database('main', 'aaaa1111-x'), database('logs', 'bbbb2222-y')];

  it('finds a database by name, database name or id prefix', () => {
    expect(findDatabase(list, 'logs').label).toBe('logs');
    expect(findDatabase(list, 's1_main').label).toBe('main');
    expect(findDatabase(list, 'bbbb').label).toBe('logs');
    expect(findDatabase([list[0]!]).label).toBe('main');
    expect(() => findDatabase(list)).toThrow('kilka baz');
    expect(() => findDatabase(list, 'nic')).toThrow('Nie ma bazy');
    expect(() => findDatabase([])).toThrow('hg db create');
  });

  it('prints cells and results on one line', () => {
    expect(cellText('a\nb')).toBe('a b');
    expect(cellText({ x: 1 })).toBe('{"x":1}');
    expect(cellText('x'.repeat(100))).toHaveLength(60);
    const base = { rows: [], truncated: false, durationMs: 4 };
    expect(describeResult({ ...base, command: 'SELECT', rowCount: 1, columns: ['a'] })).toBe(
      '1 wiersz (4 ms)',
    );
    expect(describeResult({ ...base, command: 'SELECT', rowCount: 2, columns: ['a'] })).toBe(
      '2 wiersze (4 ms)',
    );
    expect(describeResult({ ...base, command: 'UPDATE', rowCount: 3, columns: [] })).toBe(
      'UPDATE: 3 (4 ms)',
    );
  });

  it('finds a Connect link by its name or the other server', () => {
    const link = (label: string, target: string): ConnectLink => ({
      id: `${label}-0000`,
      label,
      port: 6379,
      host: 'hg-x',
      service: null,
      url: '',
      env: 'HG_LINK_X',
      source: { identifier: 'home', name: 'Bot' },
      target: { identifier: `${target}-id`, name: target },
      active: true,
    });
    const links = [link('redis', 'Cache'), link('api', 'Panel')];
    expect(findLink(links, 'home', 'api').label).toBe('api');
    expect(findLink(links, 'home', 'cache').label).toBe('redis');
    expect(() => findLink(links, 'home', 'nic')).toThrow('Nie ma połączenia');
  });
});

describe('hg db and hg connect', () => {
  beforeEach(async () => {
    process.env.HG_CONFIG_DIR = await mkdtemp(join(tmpdir(), 'hg-test-'));
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete process.env.HG_CONFIG_DIR;
  });

  const reply = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  it('runs a read-only query on the only database', async () => {
    await writeCredentials({ token: 'hgp_x', apiUrl: 'https://api.test' });
    const server = {
      id: 's',
      identifier: 'srv-1',
      name: 'Bot',
      description: '',
      state: 'installed',
    };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(reply({ servers: [server], nextCursor: null }))
      .mockResolvedValueOnce(
        reply({ databases: [database('main', 'db-1')], linked: [], limit: 1, sizeLimitMb: 512 }),
      )
      .mockResolvedValueOnce(
        reply({
          command: 'SELECT',
          rowCount: 1,
          columns: ['n'],
          rows: [{ n: 1 }],
          truncated: false,
          durationMs: 2,
        }),
      );
    vi.stubGlobal('fetch', fetch);
    expect(await run(['db', 'query', 'select 1 as n', '--json'])).toBe(0);
    const [url, init] = fetch.mock.calls[2] as [string, RequestInit];
    expect(url).toBe('https://api.test/v1/servers/srv-1/databases/db-1/query');
    expect(JSON.parse(init.body as string)).toEqual({ sql: 'select 1 as n', readOnly: true });
  });

  it('keeps deleting a database in the panel and rejects unknown subcommands', async () => {
    expect(await run(['db', 'rm', 'main'])).toBe(2);
    expect(await run(['db', 'nope'])).toBe(2);
    expect(await run(['connect', 'nope'])).toBe(2);
    expect(await run(['connect', 'add', 'x', '--port', '99999'])).toBe(2);
  });
});
