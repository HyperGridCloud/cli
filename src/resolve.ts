import { CliError, EXIT, listServers, type Server } from './api.js';
import { projectServer } from './config.js';
import { choose, interactive } from './ui.js';

/**
 * Finds the server a command is about: `--server` (or the positional), then
 * `hypergrid.json` in this folder, then the only server on the account, then
 * a question. Accepts the full id, the identifier or its first characters,
 * or the name.
 */
export function matchServer(servers: Server[], wanted: string): Server[] {
  const needle = wanted.trim().toLowerCase();
  const exact = servers.filter(
    (server) =>
      server.id === needle ||
      server.identifier.toLowerCase() === needle ||
      server.name.toLowerCase() === needle,
  );
  if (exact.length) return exact;
  if (needle.length >= 4) {
    const prefix = servers.filter((server) => server.identifier.toLowerCase().startsWith(needle));
    if (prefix.length) return prefix;
  }
  return servers.filter((server) => server.name.toLowerCase().includes(needle));
}

export const shortId = (server: Pick<Server, 'identifier'>) => server.identifier.slice(0, 8);

export async function resolveServer(wanted?: string): Promise<Server> {
  const servers = await listServers();
  if (servers.length === 0) {
    throw new CliError('Nie masz jeszcze żadnego serwera. Kup go w panelu → Sklep.');
  }

  const target = wanted ?? (await projectServer());
  if (target) {
    const found = matchServer(servers, target);
    if (found.length === 1) return found[0]!;
    if (found.length === 0) {
      throw new CliError(`Nie ma serwera „${target}”. Wpisz \`hg servers\`, żeby zobaczyć listę.`);
    }
    if (!interactive()) {
      throw new CliError(
        `„${target}” pasuje do kilku serwerów: ${found.map((server) => server.name).join(', ')}. Podaj dokładniej.`,
        EXIT.usage,
      );
    }
    const index = await choose(
      'Który serwer?',
      found.map((server) => `${server.name} (${shortId(server)})`),
    );
    return found[index]!;
  }

  if (servers.length === 1) return servers[0]!;
  if (!interactive()) {
    throw new CliError('Masz kilka serwerów. Podaj który: --server <nazwa>.', EXIT.usage);
  }
  const index = await choose(
    'Który serwer?',
    servers.map((server) => `${server.name} (${shortId(server)})`),
  );
  return servers[index]!;
}
