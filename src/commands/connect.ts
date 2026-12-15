import { CliError, EXIT, listServers, request, type Server } from '../api.js';
import { readProject } from '../project.js';
import { matchServer, resolveServer, shortId } from '../resolve.js';
import { c, confirm, fields, info, interactive, json, ok, table, warn } from '../ui.js';
import type { Options } from '../options.js';

/**
 * `hg connect`: HyperGrid Connect, private links between your servers in one
 * location (a bot reaching your Redis, PostgreSQL or another bot's API).
 */

interface End {
  identifier: string;
  name: string;
}

export interface ConnectLink {
  id: string;
  label: string;
  port: number;
  host: string;
  service: 'redis' | 'postgres' | null;
  url: string;
  env: string;
  source: End;
  target: End;
  active: boolean;
}

interface ConnectList {
  outgoing: ConnectLink[];
  incoming: ConnectLink[];
  service: {
    kind: 'redis' | 'postgres';
    name: string;
    host: string;
    port: number;
    user: string;
    database: string | null;
    url: string;
  } | null;
}

const SERVICE = { redis: 'Redis', postgres: 'PostgreSQL' } as const;

async function connectServer(options: Options) {
  const config = await readProject();
  return resolveServer(options.server ?? config?.server);
}

const list = (server: Server) => request<ConnectList>(`servers/${server.identifier}/connect`);

/** A link of this server by its name, the other server's name, or the first characters of its id. */
export function findLink(links: ConnectLink[], home: string, wanted: string): ConnectLink {
  const needle = wanted.trim().toLowerCase();
  const other = (link: ConnectLink) =>
    link.source.identifier === home ? link.target : link.source;
  const matches = links.filter(
    (link) =>
      link.label === needle ||
      link.id === needle ||
      (needle.length >= 4 && link.id.startsWith(needle)) ||
      other(link).name.toLowerCase() === needle ||
      other(link).identifier.startsWith(needle),
  );
  if (matches.length === 1) return matches[0]!;
  if (!matches.length) throw new CliError(`Nie ma połączenia „${wanted}”. Lista: hg connect ls`);
  throw new CliError(`„${wanted}” pasuje do kilku połączeń; podaj jego nazwę.`, EXIT.usage);
}

export async function connectCommand(args: string[], options: Options) {
  const [sub = 'ls', target] = args;
  switch (sub) {
    case 'ls':
    case 'list':
    case 'status':
      return connectList(options);
    case 'add':
    case 'create':
      return connectAdd(target, options);
    case 'rm':
    case 'remove':
    case 'delete':
      return connectRemove(target, options);
    case 'creds':
    case 'credentials':
      return connectCredentials(options);
    default:
      throw new CliError(`Nie znam „hg connect ${sub}”. Dostępne: ls, add, rm, creds.`, EXIT.usage);
  }
}

async function connectList(options: Options) {
  const server = await connectServer(options);
  const result = await list(server);
  if (options.json) return json(result);
  if (result.service) {
    info(
      `${c.bold(server.name)} to ${SERVICE[result.service.kind]}: inne Twoje serwery łączą się z nim przez hg connect add ${shortId(server)}.`,
    );
  }
  if (!result.outgoing.length && !result.incoming.length) {
    info(`${server.name}: brak połączeń. Dodaj: hg connect add <serwer> [--port N]`);
    return;
  }
  if (result.outgoing.length) {
    info(c.dim('Ten serwer łączy się z:'));
    table(
      ['NAZWA', 'SERWER', 'ADRES', 'ZMIENNA', ''],
      result.outgoing.map((link) => [
        link.label,
        link.target.name,
        `${link.host}:${link.port}`,
        link.env,
        link.active ? '' : c.yellow('po restarcie'),
      ]),
    );
  }
  if (result.incoming.length) {
    if (result.outgoing.length) info('');
    info(c.dim('Z tym serwerem łączą się:'));
    table(
      ['NAZWA', 'SERWER', 'PORT'],
      result.incoming.map((link) => [link.label, link.source.name, String(link.port)]),
    );
  }
}

/** `hg connect add <serwer> [--port N] [--label nazwa]`: this server reaches <serwer>. */
async function connectAdd(wanted: string | undefined, options: Options) {
  if (!wanted) {
    throw new CliError(
      'Podaj serwer, z którym połączyć: hg connect add <serwer> [--port N]',
      EXIT.usage,
    );
  }
  let port: number | undefined;
  if (options.port !== undefined) {
    port = Number(options.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new CliError('Port to liczba od 1 do 65535.', EXIT.usage);
    }
  }
  const server = await connectServer(options);
  const found = matchServer(
    (await listServers()).filter((row) => row.identifier !== server.identifier),
    wanted,
  );
  if (found.length !== 1) {
    throw new CliError(
      found.length
        ? `„${wanted}” pasuje do kilku serwerów: ${found.map((row) => row.name).join(', ')}. Podaj dokładniej.`
        : `Nie ma innego serwera „${wanted}”. Lista: hg servers`,
      found.length ? EXIT.usage : EXIT.error,
    );
  }
  const target = found[0]!;
  const { link } = await request<{ link: ConnectLink }>(`servers/${server.identifier}/connect`, {
    body: {
      target: target.identifier,
      ...(port ? { port } : {}),
      ...(options.label ? { label: options.label } : {}),
    },
  });
  if (options.json) return json(link);
  // `env` names the URL variable; HOST and PORT share its prefix.
  const prefix = link.env.replace(/_URL$/, '');
  ok(
    `${c.bold(server.name)} łączy się teraz z ${c.bold(target.name)} pod ${link.host}:${link.port}.`,
  );
  info(
    c.dim(
      `Bot dostanie ${prefix}_HOST, ${prefix}_PORT i ${prefix}_URL przy następnym starcie: hg restart`,
    ),
  );
}

async function connectRemove(wanted: string | undefined, options: Options) {
  if (!wanted) throw new CliError('Podaj połączenie: hg connect rm <nazwa|serwer>', EXIT.usage);
  const server = await connectServer(options);
  const result = await list(server);
  const link = findLink([...result.outgoing, ...result.incoming], server.identifier, wanted);
  if (!options.yes) {
    if (!interactive()) throw new CliError('Potwierdź usunięcie: --yes', EXIT.usage);
    const sure = await confirm(
      `Usunąć połączenie „${link.label}” (${link.source.name} → ${link.target.name}:${link.port})? Port zamknie się od razu.`,
    );
    if (!sure) {
      info('Nic nie zmieniłem.');
      return;
    }
  }
  await request(`servers/${server.identifier}/connect/${link.id}`, { method: 'DELETE' });
  if (options.json) return json({ removed: link.id });
  ok(`Usunięto połączenie „${link.label}”.`);
}

/** Password of this server when it is a Redis or PostgreSQL server. */
async function connectCredentials(options: Options) {
  const server = await connectServer(options);
  const credentials = await request<{ password: string; url: string }>(
    `servers/${server.identifier}/connect/credentials`,
  ).catch((error: unknown) => {
    if (error instanceof CliError && error.code === 'NOT_FOUND') {
      throw new CliError(`${server.name} nie jest serwerem Redis ani PostgreSQL.`);
    }
    throw error;
  });
  if (options.json) return json(credentials);
  warn('Poniżej jest hasło. Nie wklejaj go publicznie.');
  fields([
    ['Hasło', credentials.password],
    ['URL', credentials.url],
  ]);
  info(c.dim('Adres działa tylko z serwerów połączonych przez hg connect add.'));
}
