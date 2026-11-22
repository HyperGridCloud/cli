import { createHash } from 'node:crypto';
import { createReadStream, watch, type FSWatcher } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { stdout } from 'node:process';
import { CliError, EXIT, request } from '../api.js';
import {
  assertProjectFolder,
  CONFIG_FILE,
  DEFAULT_SKIP_DIRS,
  planDeploy,
  readProject,
  scanProject,
  type LocalFile,
  type RemoteFile,
} from '../project.js';
import { shortId } from '../resolve.js';
import { openConsole, type ConsoleConnection, type PowerState } from '../socket.js';
import { tarGz } from '../tar.js';
import { bytes, c, fail, files, info, json, ok, plural, warn } from '../ui.js';
import type { Options } from '../options.js';
import { projectServer } from './deploy.js';

/**
 * `hg dev`: a light working mode. Watches the folder locally (no polling of
 * the server), sends only the files that were saved, then restarts the bot at
 * most once every 10 s. Deletions are never sent; that is `hg deploy`'s job.
 */

const DEBOUNCE_MS = 1_500;
const RESTART_EVERY_MS = 10_000;
const DEPENDENCY_FILES = [
  'package.json',
  'package-lock.json',
  'requirements.txt',
  'pyproject.toml',
];

const STATE: Record<PowerState, string> = {
  running: 'działa',
  starting: 'uruchamia się',
  stopping: 'zatrzymuje się',
  offline: 'wyłączony',
};

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

const clock = () => new Date().toLocaleTimeString('pl-PL');

export async function dev(options: Options) {
  const root = process.cwd();
  await assertProjectFolder(root);
  const config = await readProject(root);
  const server = await projectServer(options, config);
  if (server.state !== 'installed') {
    throw new CliError(`Serwer ${server.name} nie jest gotowy (${server.state}).`, EXIT.conflict);
  }

  // One comparison at the start, only to say whether the server is behind.
  const [scan, remote, limits] = await Promise.all([
    scanProject(root, config),
    request<{ files: RemoteFile[] }>(`servers/${server.identifier}/files/manifest`, {
      method: 'POST',
      body: {},
    }),
    request<{ maxFiles: number; maxBytes: number }>(`servers/${server.identifier}/dev/sessions`, {
      method: 'POST',
      body: {},
    }),
  ]);
  const known = new Map(scan.files.map((file) => [file.path, file.sha256]));
  const behind = planDeploy(scan, remote.files);
  const restartEnabled = !options.noRestart && config?.restartAfterDeploy !== false;

  info(`${c.bold('hg dev')} → ${c.bold(server.name)} ${c.dim(`(${shortId(server)})`)}`);
  info(
    c.dim(
      `Po zapisie wysyłam tylko zmienione pliki${restartEnabled ? ' i restartuję bota (najwyżej co 10 s)' : ''}. Ctrl+C kończy.`,
    ),
  );
  const difference = behind.created.length + behind.changed.length;
  if (difference) {
    warn(
      `Serwer różni się od tego folderu w ${difference === 1 ? '1 pliku' : `${difference} plikach`}. hg dev wyśle tylko to, co zapiszesz od teraz; resztę wyrówna hg deploy.`,
    );
  }

  let connection: ConsoleConnection | null = null;
  let closing = false;
  let attempt = 0;
  const connect = async () => {
    connection = await openConsole(server.identifier, {
      onReady: () => {
        attempt = 0;
      },
      onOutput: (line) => stdout.write(`${c.dim('│')} ${line}\n`),
      onStatus: (state) => info(c.dim(`— ${STATE[state] ?? state} —`)),
      onSystem: (text) => info(c.dim(`[HyperGrid] ${text}`)),
      onError: (text) => fail(`Konsola: ${text}`),
      onClose: () => {
        if (closing) return;
        const delay = Math.min(1000 * 2 ** attempt, 30_000);
        attempt += 1;
        setTimeout(() => void connect().catch(() => undefined), delay);
      },
    });
  };
  await connect().catch(() => warn('Konsola niedostępna; pliki i tak będą wysyłane.'));

  let lastRestart = 0;
  let restartTimer: NodeJS.Timeout | null = null;
  const restart = () => {
    if (!restartEnabled) return;
    if (restartTimer) return;
    const wait = Math.max(0, lastRestart + RESTART_EVERY_MS - Date.now());
    restartTimer = setTimeout(() => {
      restartTimer = null;
      lastRestart = Date.now();
      if (connection) {
        connection.send('set state', ['restart']);
        info(c.cyan(`↻ ${clock()} restart`));
      } else {
        warn('Brak połączenia z konsolą; uruchom ponownie ręcznie: hg restart');
      }
    }, wait);
  };

  const pending = new Set<string>();
  let flushTimer: NodeJS.Timeout | null = null;
  let pushing = false;
  let pushes = 0;
  let sentFiles = 0;

  const schedule = (delay = DEBOUNCE_MS) => {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => void flush(), delay);
  };

  const flush = async () => {
    flushTimer = null;
    if (pushing) return schedule();
    const paths = [...pending].sort();
    pending.clear();
    if (!paths.length) return;

    const uploads: LocalFile[] = [];
    const removed: string[] = [];
    for (const path of paths) {
      const full = join(root, path);
      const stat = await lstat(full).catch(() => null);
      if (!stat) {
        if (known.has(path)) removed.push(path);
        continue;
      }
      if (!stat.isFile()) continue;
      let sha256: string;
      try {
        sha256 = await hashFile(full);
      } catch {
        continue; // Gone or locked mid-save; the next event brings it back.
      }
      if (known.get(path) === sha256) continue; // Saved without changes.
      uploads.push({
        path,
        size: stat.size,
        sha256,
        exec: process.platform !== 'win32' && (stat.mode & 0o111) !== 0,
      });
    }
    if (removed.length) {
      info(c.dim(`  usunięte lokalnie (nie wysyłam, zrobi to hg deploy): ${removed.join(', ')}`));
      for (const path of removed) known.delete(path);
    }
    if (!uploads.length) return;
    const size = uploads.reduce((total, file) => total + file.size, 0);
    if (uploads.length > limits.maxFiles || size > limits.maxBytes) {
      warn(
        `Zmieniło się naraz ${files(uploads.length)} (${bytes(size)}): to za dużo dla hg dev. Wyślij to komendą hg deploy.`,
      );
      return;
    }

    pushing = true;
    try {
      const plan = JSON.stringify({
        files: uploads.map(({ path, size: bytes, sha256, exec }) => ({
          path,
          size: bytes,
          sha256,
          exec,
        })),
      });
      const body = async function* () {
        yield Buffer.from(`${plan}\n`);
        for await (const chunk of tarGz(root, uploads)) yield chunk as Buffer;
      };
      const result = await request<{ written: number }>(`servers/${server.identifier}/dev/push`, {
        stream: { body: body(), contentType: 'application/x-hg-dev' },
        timeoutMs: 5 * 60 * 1000,
      });
      for (const file of uploads) known.set(file.path, file.sha256);
      pushes += 1;
      sentFiles += result.written;
      const names = uploads.map((file) => file.path);
      info(
        `${c.green('✔')} ${clock()} wysłano ${names.length > 3 ? files(names.length) : names.join(', ')} ${c.dim(`(${bytes(size)})`)}`,
      );
      const deps = uploads.find((file) => DEPENDENCY_FILES.includes(file.path));
      if (deps) {
        warn(`${deps.path} się zmienił: uruchom hg deploy, żeby serwer zainstalował zależności.`);
      }
      restart();
    } catch (error) {
      const message = error instanceof CliError ? error.message : (error as Error).message;
      if (error instanceof CliError && error.exitCode === EXIT.auth) {
        fail(message);
        stop(EXIT.auth);
        return;
      }
      // Keep the files for the next try: a deployment may be running, or the network blinked.
      for (const file of uploads) pending.add(file.path);
      fail(`${clock()} nie wysłano: ${message} Ponowię za chwilę.`);
      schedule(5_000);
    } finally {
      pushing = false;
    }
  };

  const relevant = (path: string) => {
    if (!path || path === CONFIG_FILE) return false;
    const segments = path.split('/');
    if (segments.some((segment) => DEFAULT_SKIP_DIRS.includes(segment))) return false;
    if (scan.keep.matches(path)) return false;
    for (let index = 1; index < segments.length; index += 1) {
      if (scan.ignore.matches(segments.slice(0, index).join('/'), true)) return false;
    }
    return !scan.ignore.matches(path);
  };

  let watcher: FSWatcher;
  try {
    watcher = watch(root, { recursive: true }, (_event, filename) => {
      if (!filename) return;
      const path = filename.toString().split(sep).join('/');
      if (!relevant(path)) return;
      pending.add(path);
      schedule();
    });
  } catch (error) {
    throw new CliError(`Nie mogę obserwować folderu: ${(error as Error).message}`);
  }

  let resolveDone: (code: number) => void = () => undefined;
  const done = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });
  function stop(code: number = EXIT.ok) {
    closing = true;
    watcher.close();
    if (flushTimer) clearTimeout(flushTimer);
    if (restartTimer) clearTimeout(restartTimer);
    connection?.close();
    resolveDone(code);
  }
  process.once('SIGINT', () => stop());

  const code = await done;
  if (options.json) {
    json({ server: server.identifier, pushes, files: sentFiles });
  } else {
    info('');
    ok(
      pushes
        ? `Koniec hg dev: ${plural(pushes, 'wysłanie', 'wysłania', 'wysłań')}, ${files(sentFiles)}. Pełne wyrównanie (z usuwaniem): hg deploy`
        : 'Koniec hg dev. Nic nie wysłałem.',
    );
  }
  if (code !== EXIT.ok) throw new CliError('Sesja hg dev przerwana.', code);
}
