import { createWriteStream, openAsBlob } from 'node:fs';
import { lstat, rename, rm } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { posix } from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import { stdout } from 'node:process';
import { CliError, EXIT, request, USER_AGENT, type Server } from '../api.js';
import { readProject, type RemoteFile } from '../project.js';
import { resolveServer } from '../resolve.js';
import { bytes, c, confirm, files, info, interactive, json, ok, spinner, table } from '../ui.js';
import type { Options } from '../options.js';
import { createBackup } from './backup.js';

/**
 * `hg files ls/cat/get/put/mv/mkdir/rm`: single file operations, the same ones
 * the panel's file manager uses. Paths are on the server, relative to its root
 * (`src/index.js` and `/src/index.js` mean the same).
 */

interface Entry {
  name: string;
  size: number;
  isFile: boolean;
  isDirectory: boolean;
  isSymlink: boolean;
  modifiedAt: string;
}

/** Removing more than this many files makes a backup first. */
const BACKUP_ABOVE = 10;

export function serverPath(value: string | undefined): string {
  const clean = posix.normalize(`/${(value ?? '').replace(/\\/g, '/')}`);
  if (clean.split('/').includes('..'))
    throw new CliError('Ścieżka nie może wychodzić poza serwer.', EXIT.usage);
  return clean === '/' ? '/' : clean.replace(/\/+$/, '');
}

const need = (value: string | undefined, usage: string) => {
  if (!value) throw new CliError(`Użycie: ${usage}`, EXIT.usage);
  return value;
};

async function filesServer(options: Options) {
  const config = await readProject();
  return resolveServer(options.server ?? config?.server);
}

async function list(server: Server, directory: string): Promise<Entry[]> {
  const { entries } = await request<{ entries: Entry[] }>(
    `servers/${server.identifier}/files/list?directory=${encodeURIComponent(directory)}`,
  );
  return entries;
}

/** The entry for `path`, or null when it does not exist. */
async function stat(server: Server, path: string): Promise<Entry | null> {
  if (path === '/') return null;
  const entries = await list(server, posix.dirname(path)).catch(() => [] as Entry[]);
  return entries.find((entry) => entry.name === posix.basename(path)) ?? null;
}

export async function filesCommand(args: string[], options: Options) {
  const [sub = 'ls', ...rest] = args;
  const known = [
    'ls',
    'list',
    'cat',
    'get',
    'download',
    'put',
    'upload',
    'mv',
    'rename',
    'mkdir',
    'rm',
    'delete',
  ];
  if (!known.includes(sub)) {
    throw new CliError(
      `Nie znam „hg files ${sub}”. Dostępne: ls, cat, get, put, mv, mkdir, rm.`,
      EXIT.usage,
    );
  }
  const server = await filesServer(options);
  switch (sub) {
    case 'ls':
    case 'list':
      return filesLs(server, rest[0], options);
    case 'cat':
      return filesCat(server, need(rest[0], 'hg files cat <plik>'), options);
    case 'get':
    case 'download':
      return filesGet(server, need(rest[0], 'hg files get <plik> [cel]'), rest[1], options);
    case 'put':
    case 'upload':
      return filesPut(
        server,
        need(rest[0], 'hg files put <plik lokalny> [katalog]'),
        rest[1],
        options,
      );
    case 'mv':
    case 'rename':
      return filesMv(
        server,
        need(rest[0], 'hg files mv <z> <do>'),
        need(rest[1], 'hg files mv <z> <do>'),
        options,
      );
    case 'mkdir':
      return filesMkdir(server, need(rest[0], 'hg files mkdir <katalog>'), options);
    case 'rm':
    case 'delete':
      if (!rest.length) throw new CliError('Użycie: hg files rm <ścieżka>… [-r]', EXIT.usage);
      return filesRm(server, rest, options);
    default:
      throw new CliError(
        `Nie znam „hg files ${sub}”. Dostępne: ls, cat, get, put, mv, mkdir, rm.`,
        EXIT.usage,
      );
  }
}

async function filesLs(server: Server, directory: string | undefined, options: Options) {
  const path = serverPath(directory);
  const entries = await list(server, path);
  if (options.json) return json(entries);
  entries.sort((a, b) =>
    a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name) : a.isDirectory ? -1 : 1,
  );
  if (!entries.length) {
    info(c.dim(`${path} jest pusty.`));
    return;
  }
  table(
    ['NAZWA', 'ROZMIAR', 'ZMIENIONY'],
    entries.map((entry) => [
      entry.isDirectory
        ? c.blue(`${entry.name}/`)
        : entry.isSymlink
          ? c.cyan(`${entry.name}@`)
          : entry.name,
      entry.isDirectory ? '' : bytes(entry.size),
      new Date(entry.modifiedAt).toLocaleString('pl-PL', {
        dateStyle: 'short',
        timeStyle: 'short',
      }),
    ]),
  );
}

async function filesCat(server: Server, file: string, options: Options) {
  const { content } = await request<{ content: string }>(
    `servers/${server.identifier}/files/contents?file=${encodeURIComponent(serverPath(file))}`,
  );
  if (options.json) return json({ file: serverPath(file), content });
  stdout.write(content.endsWith('\n') || !content ? content : `${content}\n`);
}

async function filesGet(
  server: Server,
  file: string,
  target: string | undefined,
  options: Options,
) {
  const path = serverPath(file);
  let destination = resolve(target ?? basename(path));
  const existing = await lstat(destination).catch(() => null);
  if (existing?.isDirectory()) destination = join(destination, basename(path));
  else if (existing && !options.yes) {
    if (!interactive())
      throw new CliError(`${destination} już istnieje; nadpisanie: --yes`, EXIT.usage);
    if (!(await confirm(`${destination} już istnieje. Nadpisać?`))) return;
  }

  const { url } = await request<{ url: string }>(`servers/${server.identifier}/files/download`, {
    body: { file: path },
  });
  const response = await fetch(url, {
    headers: { 'user-agent': USER_AGENT },
    signal: AbortSignal.timeout(60 * 60 * 1000),
  });
  if (!response.ok || !response.body) {
    throw new CliError(
      response.status === 404
        ? `Nie ma pliku ${path}.`
        : `Pobieranie nie powiodło się (${response.status}).`,
    );
  }
  const total = Number(response.headers.get('content-length') ?? 0);
  const partial = `${destination}.hgpart`;
  let done = 0;
  const spin = spinner(`Pobieram ${path}…`);
  try {
    await pipeline(
      Readable.fromWeb(response.body as WebReadableStream),
      async function* (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          done += chunk.length;
          spin.update(`Pobieram ${path}… ${bytes(done)}${total ? ` z ${bytes(total)}` : ''}`);
          yield chunk;
        }
      },
      createWriteStream(partial),
    );
    await rename(partial, destination);
  } catch (error) {
    await rm(partial, { force: true });
    throw new CliError(`Pobieranie przerwane: ${(error as Error).message}`);
  } finally {
    spin.stop();
  }
  if (options.json) return json({ file: path, saved: destination, bytes: done });
  ok(`Zapisano ${destination} (${bytes(done)}).`);
}

async function filesPut(
  server: Server,
  local: string,
  directory: string | undefined,
  options: Options,
) {
  const source = resolve(local);
  const info_ = await lstat(source).catch(() => null);
  if (!info_?.isFile()) {
    throw new CliError(`${local} nie jest plikiem. Całe foldery wysyła hg deploy.`, EXIT.usage);
  }
  const target = serverPath(directory);
  const { url, maxFileSizeMb } = await request<{ url: string; maxFileSizeMb: number }>(
    `servers/${server.identifier}/files/upload`,
    { body: {} },
  );
  if (info_.size > maxFileSizeMb * 1024 * 1024) {
    throw new CliError(
      `Plik ma ${bytes(info_.size)}; przez hg files put można wysłać do ${maxFileSizeMb} MB. Większe: hg deploy.`,
    );
  }
  const form = new FormData();
  form.append('files', await openAsBlob(source), basename(source));
  const spin = spinner(`Wysyłam ${basename(source)} (${bytes(info_.size)})…`);
  let response: Response;
  try {
    response = await fetch(`${url}&directory=${encodeURIComponent(target)}`, {
      method: 'POST',
      headers: { 'user-agent': USER_AGENT },
      body: form,
      signal: AbortSignal.timeout(60 * 60 * 1000),
    });
  } finally {
    spin.stop();
  }
  if (!response.ok) {
    throw new CliError(
      `Wysyłanie nie powiodło się (${response.status}). Na serwerze nic się nie zmieniło.`,
    );
  }
  const placed = posix.join(target, basename(source));
  if (options.json) return json({ file: placed, bytes: info_.size });
  ok(`Wysłano ${placed} (${bytes(info_.size)}).`);
}

async function filesMv(server: Server, from: string, to: string, options: Options) {
  const source = serverPath(from);
  let destination = serverPath(to);
  // `mv plik.js katalog/` (or onto an existing folder) moves into it.
  const into = to.endsWith('/') || (await stat(server, destination))?.isDirectory;
  if (into) destination = posix.join(destination, posix.basename(source));
  await request(`servers/${server.identifier}/files/rename`, {
    body: { root: '/', files: [{ from: source.slice(1), to: destination.slice(1) }] },
  });
  if (options.json) return json({ from: source, to: destination });
  ok(`${source} → ${destination}`);
}

async function filesMkdir(server: Server, directory: string, options: Options) {
  const path = serverPath(directory);
  if (path === '/') throw new CliError('Podaj nazwę katalogu.', EXIT.usage);
  await request(`servers/${server.identifier}/files/create-directory`, {
    body: { root: posix.dirname(path), name: posix.basename(path) },
  });
  if (options.json) return json({ created: path });
  ok(`Utworzono ${path}/`);
}

async function filesRm(server: Server, targets: string[], options: Options) {
  const paths = [...new Set(targets.map(serverPath))];
  if (paths.includes('/'))
    throw new CliError('Nie usuwam całego serwera. Do tego jest panel.', EXIT.usage);

  const entries = await Promise.all(
    paths.map(async (path) => [path, await stat(server, path)] as const),
  );
  const missing = entries.filter(([, entry]) => !entry).map(([path]) => path);
  if (missing.length) throw new CliError(`Nie ma: ${missing.join(', ')}`);
  const folders = entries.filter(([, entry]) => entry!.isDirectory).map(([path]) => path);
  if (folders.length && !options.recursive) {
    throw new CliError(
      `${folders.join(', ')} to katalog. Usuwanie katalogu: hg files rm -r`,
      EXIT.usage,
    );
  }

  // How many files go: folders are counted from the manifest (dependencies are not in it).
  let count = paths.length - folders.length;
  if (folders.length) {
    const { files: all } = await request<{ files: RemoteFile[] }>(
      `servers/${server.identifier}/files/manifest`,
      { method: 'POST', body: {} },
    );
    for (const folder of folders) {
      const prefix = `${folder.slice(1)}/`;
      count += all.filter((file) => file.path.startsWith(prefix)).length;
    }
  }

  if (!options.yes) {
    if (!interactive()) throw new CliError('Potwierdź usunięcie: --yes', EXIT.usage);
    info(`Usunę z ${c.bold(server.name)}:`);
    for (const path of paths) info(c.red(`  - ${path}${folders.includes(path) ? '/' : ''}`));
    if (folders.length) info(c.dim(`  razem ${files(count)}`));
    if (!(await confirm('Usunąć? Tego nie cofnie hg rollback.'))) {
      info('Nic nie zmieniłem.');
      return;
    }
  }
  if (count > BACKUP_ABOVE) {
    const backup = await createBackup(
      server,
      `Przed hg files rm ${new Date().toLocaleString('pl-PL', { dateStyle: 'short', timeStyle: 'short' })}`,
      'Kopia zapasowa się nie udała, więc niczego nie usunąłem.',
    );
    if (!options.json) ok(`Najpierw kopia: „${backup.name}” (przywrócisz: hg backup restore).`);
  }
  await request(`servers/${server.identifier}/files/delete`, {
    body: { root: '/', files: paths.map((path) => path.slice(1)) },
  });
  if (options.json) return json({ deleted: paths, files: count });
  ok(`Usunięto ${paths.join(', ')}${folders.length ? ` (${files(count)})` : ''}.`);
}
