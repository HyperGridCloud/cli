import { CliError, EXIT, request, type Server } from '../api.js';
import { readProject } from '../project.js';
import { resolveServer, shortId } from '../resolve.js';
import {
  bytes,
  c,
  confirm,
  info,
  interactive,
  json,
  ok,
  spinner,
  table,
  typedName,
  warn,
} from '../ui.js';
import type { Options } from '../options.js';

/**
 * `hg backup ls/create/restore/rm`. Backups run on the node; the API answers at
 * once, so every command that changes one waits for the node's report.
 */

export interface Backup {
  id: string;
  identifier: string;
  name: string;
  size: number;
  status: 'pending' | 'available' | 'failed' | 'restoring';
  isLocked: boolean;
  createdAt: string;
}

const WAIT_MS = 30 * 60 * 1000;

const STATUS: Record<Backup['status'], string> = {
  available: c.green('gotowa'),
  pending: c.yellow('w toku'),
  restoring: c.yellow('przywracanie'),
  failed: c.red('błąd'),
};

function when(value: string) {
  return new Date(value).toLocaleString('pl-PL', { dateStyle: 'short', timeStyle: 'short' });
}

export async function listBackups(server: Server): Promise<Backup[]> {
  const { backups } = await request<{ backups: Backup[] }>(
    `servers/${server.identifier}/backups?limit=50`,
  );
  return backups;
}

/** Polls until `done` says the backup is finished; `failure` explains a failed one. */
async function waitFor(
  server: Server,
  identifier: string,
  label: string,
  done: (backup: Backup) => boolean,
  failure: string,
): Promise<Backup> {
  const spin = spinner(label);
  const started = Date.now();
  try {
    while (Date.now() - started < WAIT_MS) {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      const current = (await listBackups(server)).find((row) => row.identifier === identifier);
      if (!current || current.status === 'failed') throw new CliError(failure);
      if (done(current)) return current;
    }
  } finally {
    spin.stop();
  }
  throw new CliError(`${failure} (trwało ponad 30 minut; sprawdź w panelu)`);
}

/** Creates a backup and waits until the node has finished it. */
export async function createBackup(server: Server, name: string, failure: string) {
  const { backup } = await request<{ backup: Backup }>(`servers/${server.identifier}/backups`, {
    body: { name: name.slice(0, 120) },
  });
  return waitFor(
    server,
    backup.identifier,
    'Robię kopię zapasową całego serwera…',
    (row) => row.status === 'available',
    failure,
  );
}

/** By id, first characters of the id (4+), or exact name. */
function findBackup(backups: Backup[], wanted: string): Backup {
  const needle = wanted.trim().toLowerCase();
  const matches = backups.filter(
    (row) =>
      row.identifier === needle ||
      (needle.length >= 4 && row.identifier.startsWith(needle)) ||
      row.name.toLowerCase() === needle,
  );
  if (matches.length === 1) return matches[0]!;
  if (!matches.length) throw new CliError(`Nie ma kopii „${wanted}”. Lista: hg backup ls`);
  throw new CliError(`„${wanted}” pasuje do kilku kopii; podaj więcej znaków ID.`, EXIT.usage);
}

async function backupServer(options: Options) {
  const config = await readProject();
  return resolveServer(options.server ?? config?.server);
}

const stamp = () => new Date().toLocaleString('pl-PL', { dateStyle: 'short', timeStyle: 'short' });

export async function backupCommand(args: string[], options: Options) {
  const [sub = 'ls', target] = args;
  switch (sub) {
    case 'ls':
    case 'list':
      return backupList(options);
    case 'create':
    case 'new':
      return backupCreate(target, options);
    case 'restore':
      return backupRestore(target, options);
    case 'rm':
    case 'delete':
      return backupRemove(target, options);
    default:
      throw new CliError(
        `Nie znam „hg backup ${sub}”. Dostępne: ls, create, restore, rm.`,
        EXIT.usage,
      );
  }
}

async function backupList(options: Options) {
  const server = await backupServer(options);
  const backups = await listBackups(server);
  if (options.json) return json(backups);
  if (!backups.length) {
    info(`${server.name}: brak kopii zapasowych. Utwórz: hg backup create`);
    return;
  }
  table(
    ['ID', 'NAZWA', 'STAN', 'ROZMIAR', 'KIEDY', ''],
    backups.map((row) => [
      row.identifier.slice(0, 8),
      row.name,
      STATUS[row.status] ?? row.status,
      row.status === 'available' ? bytes(row.size) : '',
      when(row.createdAt),
      row.isLocked ? c.dim('zablokowana') : '',
    ]),
  );
}

async function backupCreate(name: string | undefined, options: Options) {
  const server = await backupServer(options);
  const backup = await createBackup(
    server,
    name ?? `hg backup ${stamp()}`,
    'Kopia zapasowa się nie udała. Sprawdź limit kopii i miejsce w panelu.',
  );
  if (options.json) return json(backup);
  ok(`Kopia „${backup.name}” gotowa (${bytes(backup.size)}, ID ${backup.identifier.slice(0, 8)}).`);
}

async function backupRestore(wanted: string | undefined, options: Options) {
  if (!wanted) throw new CliError('Podaj kopię: hg backup restore <id|nazwa>', EXIT.usage);
  const server = await backupServer(options);
  const backup = findBackup(await listBackups(server), wanted);
  if (backup.status !== 'available') {
    throw new CliError(`Kopia „${backup.name}” nie jest gotowa (${backup.status}).`, EXIT.conflict);
  }

  if (!options.json) {
    warn(
      `Przywrócenie usuwa WSZYSTKIE obecne pliki na ${server.name} i wgrywa kopię „${backup.name}” z ${when(backup.createdAt)}.`,
    );
  }
  // A restore wipes the server, so the current state is saved first unless asked not to.
  let safety = !options.noBackup;
  if (!options.yes) {
    if (!interactive()) {
      throw new CliError('Potwierdź przywrócenie: hg backup restore <id> --yes', EXIT.usage);
    }
    if (!options.noBackup) {
      safety = await confirm('Najpierw zrobić kopię obecnego stanu? (zalecane)');
    }
    if (!(await typedName(server.name))) {
      throw new CliError('Nazwa się nie zgadza; nic nie zmieniłem.', EXIT.usage);
    }
  }
  if (safety) {
    const saved = await createBackup(
      server,
      `Przed przywróceniem ${stamp()}`,
      'Kopia obecnego stanu się nie udała, więc niczego nie przywróciłem.',
    );
    if (!options.json) ok(`Obecny stan zapisany: „${saved.name}”.`);
  }

  await request(`backups/${backup.identifier}/restore`, { body: {} });
  await waitFor(
    server,
    backup.identifier,
    `Przywracam „${backup.name}”…`,
    (row) => row.status === 'available',
    'Przywracanie się nie udało. Sprawdź serwer w panelu.',
  );
  if (options.json) return json({ restored: backup.identifier, server: server.identifier });
  ok(`Przywrócono „${backup.name}” na ${c.bold(server.name)} (${shortId(server)}).`);
  info(c.dim('Uruchom bota: hg start'));
}

async function backupRemove(wanted: string | undefined, options: Options) {
  if (!wanted) throw new CliError('Podaj kopię: hg backup rm <id|nazwa>', EXIT.usage);
  const server = await backupServer(options);
  const backup = findBackup(await listBackups(server), wanted);
  if (backup.isLocked) {
    throw new CliError(
      `Kopia „${backup.name}” jest zablokowana; odblokuj ją w panelu.`,
      EXIT.conflict,
    );
  }
  if (!options.yes) {
    if (!interactive()) throw new CliError('Potwierdź usunięcie: --yes', EXIT.usage);
    if (
      !(await confirm(
        `Usunąć kopię „${backup.name}” z ${when(backup.createdAt)}? Nie da się tego cofnąć.`,
      ))
    ) {
      info('Nic nie zmieniłem.');
      return;
    }
  }
  await request(`backups/${backup.identifier}`, { method: 'DELETE' });
  if (options.json) return json({ deleted: backup.identifier });
  ok(`Usunięto kopię „${backup.name}”.`);
}
