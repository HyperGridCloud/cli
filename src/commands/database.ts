import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { CliError, EXIT, listServers, request, type Server } from '../api.js';
import { readProject } from '../project.js';
import { matchServer, resolveServer, shortId } from '../resolve.js';
import {
  bytes,
  c,
  confirm,
  fields,
  info,
  interactive,
  json,
  ok,
  plural,
  table,
  warn,
} from '../ui.js';
import type { Options } from '../options.js';

/**
 * `hg db`: the server's PostgreSQL databases. Deleting a database stays in the
 * panel (it removes every row with no copy kept).
 */

export interface DatabaseLink {
  id: string;
  label: string;
  user: string;
  server: { identifier: string; name: string };
}

export interface Database {
  id: string;
  label: string;
  name: string;
  host: string;
  port: number;
  sizeLimitMb: number;
  sizeBytes: number;
  readOnly: boolean;
  links: DatabaseLink[];
}

interface LinkedDatabase {
  id: string;
  databaseId: string;
  label: string;
  name: string;
  home: { identifier: string; name: string };
}

interface DatabaseList {
  databases: Database[];
  linked: LinkedDatabase[];
  limit: number | null;
  sizeLimitMb: number | null;
}

interface Credentials {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  url: string;
}

export interface QueryResult {
  command: string | null;
  rowCount: number;
  columns: string[];
  rows: Record<string, unknown>[];
  truncated: boolean;
  durationMs: number;
}

const SUBCOMMANDS = 'ls, create, creds, password, share, unshare, tables, query, shell';

async function dbServer(options: Options) {
  const config = await readProject();
  return resolveServer(options.server ?? config?.server);
}

const list = (server: Server) => request<DatabaseList>(`servers/${server.identifier}/databases`);

/** By name (label), database name or the first characters of its id; the only one when not given. */
export function findDatabase(databases: Database[], wanted?: string): Database {
  if (!databases.length) {
    throw new CliError('Ten serwer nie ma bazy danych. Utwórz ją: hg db create <nazwa>');
  }
  if (!wanted) {
    if (databases.length === 1) return databases[0]!;
    throw new CliError(
      `Serwer ma kilka baz: ${databases.map((row) => row.label).join(', ')}. Podaj którą: --db <nazwa>`,
      EXIT.usage,
    );
  }
  const needle = wanted.trim().toLowerCase();
  const matches = databases.filter(
    (row) =>
      row.label === needle ||
      row.name === needle ||
      row.id === needle ||
      (needle.length >= 4 && row.id.startsWith(needle)),
  );
  if (matches.length === 1) return matches[0]!;
  if (!matches.length) throw new CliError(`Nie ma bazy „${wanted}”. Lista: hg db ls`);
  throw new CliError(`„${wanted}” pasuje do kilku baz; podaj pełną nazwę.`, EXIT.usage);
}

async function otherServer(wanted: string | undefined, home: Server, usage: string) {
  if (!wanted) throw new CliError(usage, EXIT.usage);
  const found = matchServer(
    (await listServers()).filter((row) => row.identifier !== home.identifier),
    wanted,
  );
  if (found.length === 1) return found[0]!;
  if (!found.length) throw new CliError(`Nie ma innego serwera „${wanted}”. Lista: hg servers`);
  throw new CliError(
    `„${wanted}” pasuje do kilku serwerów: ${found.map((row) => row.name).join(', ')}. Podaj dokładniej.`,
    EXIT.usage,
  );
}

export async function dbCommand(args: string[], options: Options) {
  const [sub = 'ls', ...rest] = args;
  switch (sub) {
    case 'ls':
    case 'list':
      return dbList(options);
    case 'create':
    case 'new':
      return dbCreate(rest[0], options);
    case 'creds':
    case 'credentials':
    case 'url':
      return dbCredentials(rest[0] ?? options.db, options);
    case 'password':
      return dbPassword(rest[0] ?? options.db, options);
    case 'share':
      return dbShare(rest, options);
    case 'unshare':
      return dbUnshare(rest, options);
    case 'tables':
      return dbTables(rest[0] ?? options.db, options);
    case 'query':
    case 'sql':
      return dbQuery(rest.join(' '), options);
    case 'shell':
      return dbShell(rest[0] ?? options.db, options);
    case 'rm':
    case 'delete':
      throw new CliError(
        'Bazę usuwasz w panelu (Bazy danych). Usuwa ona wszystkie dane bez kopii, więc nie robimy tego z terminala.',
        EXIT.usage,
      );
    default:
      throw new CliError(`Nie znam „hg db ${sub}”. Dostępne: ${SUBCOMMANDS}.`, EXIT.usage);
  }
}

async function dbList(options: Options) {
  const server = await dbServer(options);
  const result = await list(server);
  if (options.json) return json(result);
  if (!result.databases.length && !result.linked.length) {
    info(
      result.limit === 0
        ? `${server.name}: ten pakiet nie ma baz danych.`
        : `${server.name}: brak baz danych. Utwórz: hg db create <nazwa>`,
    );
    return;
  }
  if (result.databases.length) {
    table(
      ['NAZWA', 'ROZMIAR', 'UDOSTĘPNIONA', 'ID'],
      result.databases.map((row) => [
        row.label + (row.readOnly ? c.red(' (tylko odczyt: brak miejsca)') : ''),
        `${bytes(row.sizeBytes)} z ${row.sizeLimitMb} MB`,
        row.links.map((link) => link.server.name).join(', ') || c.dim('nie'),
        row.id.slice(0, 8),
      ]),
    );
  }
  if (result.linked.length) {
    info('');
    info(c.dim('Bazy innych Twoich serwerów, z których korzysta ten serwer:'));
    table(
      ['NAZWA', 'Z SERWERA', 'ZMIENNA'],
      result.linked.map((row) => [
        row.label,
        row.home.name,
        `DATABASE_URL_${row.label.toUpperCase()}`,
      ]),
    );
  }
  if (result.limit !== null) {
    info(c.dim(`Limit pakietu: ${result.databases.length} z ${result.limit} baz.`));
  }
}

async function dbCreate(name: string | undefined, options: Options) {
  if (!name) throw new CliError('Podaj nazwę: hg db create <nazwa> (a-z, cyfry, _)', EXIT.usage);
  const server = await dbServer(options);
  const { database } = await request<{ database: Database }>(
    `servers/${server.identifier}/databases`,
    { body: { name } },
  );
  if (options.json) return json(database);
  ok(`Baza „${database.label}” utworzona na ${c.bold(server.name)} (${shortId(server)}).`);
  info(c.dim('Bot dostanie DATABASE_URL przy następnym starcie: hg restart'));
  info(c.dim('Dane logowania: hg db creds'));
}

async function dbCredentials(wanted: string | undefined, options: Options) {
  const server = await dbServer(options);
  const database = findDatabase((await list(server)).databases, wanted);
  const credentials = await request<Credentials>(
    `servers/${server.identifier}/databases/${database.id}/credentials`,
  );
  if (options.json) return json(credentials);
  warn('Poniżej jest hasło do bazy. Nie wklejaj go publicznie.');
  fields([
    ['Host', credentials.host],
    ['Port', String(credentials.port)],
    ['Baza', credentials.database],
    ['Użytkownik', credentials.user],
    ['Hasło', credentials.password],
    ['URL', credentials.url],
  ]);
  info(c.dim('Host działa w sieci HyperGrid: łączą się z nim Twoje boty, nie Twój komputer.'));
}

async function dbPassword(wanted: string | undefined, options: Options) {
  const server = await dbServer(options);
  const database = findDatabase((await list(server)).databases, wanted);
  if (!options.yes) {
    if (!interactive()) throw new CliError('Potwierdź zmianę hasła: --yes', EXIT.usage);
    const sure = await confirm(
      `Nowe hasło do bazy „${database.label}”? Stare przestanie działać, a bot dostanie nowe przy następnym starcie.`,
    );
    if (!sure) {
      info('Nic nie zmieniłem.');
      return;
    }
  }
  await request(`servers/${server.identifier}/databases/${database.id}/rotate-password`, {
    body: {},
  });
  if (options.json) return json({ rotated: database.id });
  ok(`Nowe hasło do bazy „${database.label}” gotowe.`);
  info(c.dim('Uruchom bota ponownie, żeby je dostał: hg restart'));
}

/** `hg db share <serwer> [--db baza] [--label nazwa]` */
async function dbShare(args: string[], options: Options) {
  const server = await dbServer(options);
  const database = findDatabase((await list(server)).databases, options.db);
  const target = await otherServer(
    args[0],
    server,
    'Podaj serwer, który ma korzystać z bazy: hg db share <serwer> [--db baza]',
  );
  const { link } = await request<{ link: DatabaseLink }>(
    `servers/${server.identifier}/databases/${database.id}/links`,
    { body: { server: target.identifier, ...(options.label ? { label: options.label } : {}) } },
  );
  if (options.json) return json(link);
  ok(
    `${c.bold(target.name)} korzysta teraz z bazy „${database.label}” (własny login ${link.user}).`,
  );
  info(
    c.dim(
      `Dostanie DATABASE_URL_${link.label.toUpperCase()} przy następnym starcie: hg restart -s ${shortId(target)}`,
    ),
  );
}

/** `hg db unshare <serwer> [--db baza]` */
async function dbUnshare(args: string[], options: Options) {
  const server = await dbServer(options);
  const database = findDatabase((await list(server)).databases, options.db);
  const target = await otherServer(
    args[0],
    server,
    'Podaj serwer, któremu zabrać dostęp: hg db unshare <serwer> [--db baza]',
  );
  const link = database.links.find((row) => row.server.identifier === target.identifier);
  if (!link) {
    throw new CliError(`Baza „${database.label}” nie jest udostępniona serwerowi ${target.name}.`);
  }
  if (!options.yes) {
    if (!interactive()) throw new CliError('Potwierdź: --yes', EXIT.usage);
    const sure = await confirm(
      `Zabrać ${target.name} dostęp do bazy „${database.label}”? Jego połączenia zostaną zamknięte od razu.`,
    );
    if (!sure) {
      info('Nic nie zmieniłem.');
      return;
    }
  }
  await request(`servers/${server.identifier}/databases/${database.id}/links/${link.id}`, {
    method: 'DELETE',
  });
  if (options.json) return json({ unshared: link.id });
  ok(`${target.name} nie ma już dostępu do bazy „${database.label}”.`);
}

async function dbTables(wanted: string | undefined, options: Options) {
  const server = await dbServer(options);
  const database = findDatabase((await list(server)).databases, wanted);
  const { tables } = await request<{
    tables: { schema: string; name: string; rows: number; sizeBytes: number }[];
  }>(`servers/${server.identifier}/databases/${database.id}/tables`);
  if (options.json) return json(tables);
  if (!tables.length) {
    info(`Baza „${database.label}” nie ma jeszcze tabel.`);
    return;
  }
  table(
    ['TABELA', 'WIERSZE (OK.)', 'ROZMIAR'],
    tables.map((row) => [
      row.schema === 'public' ? row.name : `${row.schema}.${row.name}`,
      String(row.rows),
      bytes(row.sizeBytes),
    ]),
  );
}

/** A cell as one line of text, shortened so the table stays readable. */
export function cellText(value: unknown, max = 60): string {
  if (value === null || value === undefined) return c.dim('NULL');
  const text = (typeof value === 'object' ? JSON.stringify(value) : String(value)).replace(
    /\s+/g,
    ' ',
  );
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** What a query changed or returned, for people. */
export function describeResult(result: QueryResult): string {
  const time = `${result.durationMs} ms`;
  if (result.columns.length) {
    const more = result.truncated ? ', pokazuję pierwsze 1000' : '';
    return `${plural(result.rowCount, 'wiersz', 'wiersze', 'wierszy')}${more} (${time})`;
  }
  return `${result.command ?? 'OK'}${result.rowCount ? `: ${result.rowCount}` : ''} (${time})`;
}

function printResult(result: QueryResult) {
  if (result.columns.length) {
    table(
      result.columns,
      result.rows.map((row) => result.columns.map((column) => cellText(row[column]))),
    );
  }
  info(c.dim(describeResult(result)));
}

async function runSql(server: Server, database: Database, sql: string, write: boolean) {
  return request<QueryResult>(`servers/${server.identifier}/databases/${database.id}/query`, {
    body: { sql, readOnly: !write },
  });
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** `hg db query "select …" [--db baza] [--write]`; `-` or nothing on a pipe reads SQL from stdin. */
async function dbQuery(text: string, options: Options) {
  let sql = text.trim();
  if ((!sql || sql === '-') && !stdin.isTTY) sql = (await readStdin()).trim();
  if (!sql) throw new CliError('Podaj zapytanie: hg db query "select …"', EXIT.usage);
  const server = await dbServer(options);
  const database = findDatabase((await list(server)).databases, options.db);
  const result = await runSql(server, database, sql, options.write);
  if (options.json) return json(result);
  printResult(result);
}

/** A small SQL console over the API. Statements end with `;`. */
async function dbShell(wanted: string | undefined, options: Options) {
  if (!interactive()) throw new CliError('hg db shell działa tylko w terminalu.', EXIT.usage);
  const server = await dbServer(options);
  const database = findDatabase((await list(server)).databases, wanted);
  info(
    `Baza ${c.bold(database.label)} na ${server.name}. ${
      options.write ? c.yellow('Zmiany danych są włączone.') : 'Tylko odczyt (zmiany: --write).'
    }`,
  );
  info(c.dim('Zapytanie kończ średnikiem. \\q albo Ctrl+C: wyjście. Limit: 10 s i 1000 wierszy.'));
  const rl = createInterface({ input: stdin, output: stdout, terminal: true });
  let closed = false;
  rl.on('close', () => (closed = true));
  let buffer = '';
  try {
    for (;;) {
      const line = await rl.question(buffer ? c.dim('...> ') : `${database.label}> `);
      if (!buffer && /^\s*(\\q|exit|quit)\s*$/i.test(line)) break;
      buffer += `${line}\n`;
      if (!buffer.trim().endsWith(';')) continue;
      const sql = buffer.trim();
      buffer = '';
      try {
        printResult(await runSql(server, database, sql, options.write));
      } catch (error) {
        if (!(error instanceof CliError) || error.exitCode === EXIT.auth) throw error;
        warn(error.message);
      }
    }
  } catch (error) {
    // Ctrl+C or Ctrl+D closes the console quietly.
    if ((error as { code?: string }).code !== 'ABORT_ERR' && !closed) throw error;
  } finally {
    rl.close();
  }
}
