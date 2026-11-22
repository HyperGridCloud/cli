import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { CliError, EXIT, request, requestRaw } from '../api.js';
import {
  CONFIG_FILE,
  planPull,
  readProject,
  scanProject,
  writeProject,
  type RemoteFile,
} from '../project.js';
import { resolveServer, shortId } from '../resolve.js';
import { readTar } from '../untar.js';
import { bytes, c, confirm, files, info, interactive, json, ok, spinner, warn } from '../ui.js';
import type { Options } from '../options.js';

/** Paths per request; the API takes up to 20 000. */
const BATCH = 5_000;

function sample(paths: string[], limit = 4) {
  const shown = paths.slice(0, limit).join(', ');
  return paths.length > limit ? `${shown} … (+${paths.length - limit})` : shown;
}

async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * `hg pull`: downloads what the server has and this folder does not (or has
 * differently). Never deletes anything locally; overwriting a local file asks
 * first. Bot data, logs and ignored files (`.env`) only with `--all`.
 */
export async function pull(options: Options) {
  const root = process.cwd();
  if (resolve(root) === resolve(homedir())) {
    throw new CliError(
      'To jest Twój folder domowy. Utwórz folder na bota i wejdź do niego.',
      EXIT.usage,
    );
  }
  const config = await readProject(root);
  const entries = (await readdir(root).catch(() => [] as string[])).filter(
    (name) => !['.hypergrid', '.git', '.DS_Store'].includes(name),
  );
  const server = await resolveServer(options.server ?? config?.server);

  const spin = spinner(`Porównuję z ${server.name}…`);
  let remote: RemoteFile[];
  let scan;
  try {
    [scan, { files: remote }] = await Promise.all([
      scanProject(root, config),
      request<{ files: RemoteFile[] }>(`servers/${server.identifier}/files/manifest`, {
        method: 'POST',
        body: {},
      }),
    ]);
  } finally {
    spin.stop();
  }
  const plan = planPull(scan, remote, options.all);

  // Ignored files are not scanned; with --all they may still exist here.
  for (const file of [...plan.created]) {
    if (await exists(join(root, file.path))) {
      plan.created.splice(plan.created.indexOf(file), 1);
      plan.changed.push(file);
    }
  }

  if (!options.json) {
    info(`${c.bold(server.name)} ${c.dim(`(${shortId(server)})`)} → ${c.bold('ten folder')}`);
    const line = (symbol: string, list: RemoteFile[], label: string) => {
      if (list.length) {
        info(
          `  ${symbol} ${String(list.length).padStart(4)} ${label.padEnd(14)} ${c.dim(sample(list.map((file) => file.path)))}`,
        );
      }
    };
    line(c.green('+'), plan.created, 'nowe');
    line(c.yellow('~'), plan.changed, 'inne niż tu');
    info(`  ${c.dim('=')} ${String(plan.unchanged).padStart(4)} bez zmian`);
    if (plan.skipped.length) {
      info(
        c.dim(`  pomijam dane bota, logi i ignorowane: ${sample(plan.skipped)} (wszystko: --all)`),
      );
    }
    if (plan.invalid.length) {
      warn(`Tych nazw nie da się zapisać w tym systemie: ${sample(plan.invalid)}`);
    }
    if (plan.localOnly) {
      info(c.dim(`  tylko w tym folderze: ${files(plan.localOnly)} (zostają)`));
    }
  }

  let overwrite = plan.changed;
  if (plan.changed.length && !options.yes) {
    if (!interactive()) {
      warn(
        `${files(plan.changed.length)} różni się od wersji z serwera; nie nadpisuję (nadpisanie: hg pull --yes).`,
      );
      overwrite = [];
    } else if (!options.dryRun) {
      info('');
      info('Te pliki są tu inne niż na serwerze; pobranie zastąpi Twoją wersję:');
      for (const file of plan.changed.slice(0, 15)) info(c.yellow(`  ~ ${file.path}`));
      if (plan.changed.length > 15) info(c.dim(`  … i ${plan.changed.length - 15} więcej`));
      if (!(await confirm('Nadpisać je wersją z serwera?'))) overwrite = [];
    }
  }

  const wanted = [...plan.created, ...overwrite];
  if (!wanted.length) {
    if (options.json) return json({ server: server.identifier, downloaded: 0 });
    ok(plan.changed.length ? 'Nic nie pobrałem.' : 'Ten folder ma już wszystko z serwera.');
    return;
  }
  if (options.dryRun) {
    if (options.json) {
      return json({ server: server.identifier, download: wanted.map((file) => file.path) });
    }
    info(c.dim('--dry-run: nic nie pobrałem.'));
    return;
  }

  const total = wanted.reduce((sum, file) => sum + file.size, 0);
  const staging = join(root, '.hypergrid', 'pull', randomUUID());
  const byPath = new Map(wanted.map((file) => [file.path, file]));
  const received = new Map<string, { exec: boolean; changedOnServer: boolean }>();
  const started = Date.now();
  let done = 0;
  const progress = spinner('Pobieram…');

  try {
    for (let offset = 0; offset < wanted.length; offset += BATCH) {
      const batch = wanted.slice(offset, offset + BATCH);
      const response = await requestRaw(`servers/${server.identifier}/files/pull`, {
        body: { files: batch.map((file) => file.path) },
        timeoutMs: 60 * 60 * 1000,
      });
      if (!response.body) throw new CliError('Serwer nie wysłał plików.');
      const gunzip = createGunzip();
      const source = Readable.fromWeb(response.body as WebReadableStream);
      // Settles to the error (or null), so a failure mid-way is never unhandled.
      const piping = pipeline(source, gunzip).then(
        () => null,
        (error: unknown) => error as Error,
      );
      try {
        await readTar(gunzip, async (entry, body) => {
          const file = byPath.get(entry.path);
          if (!file || received.has(entry.path)) {
            throw new CliError(`Serwer wysłał nieoczekiwany plik: ${entry.path}`);
          }
          const target = join(staging, entry.path);
          await mkdir(dirname(target), { recursive: true });
          const hash = createHash('sha256');
          const out = createWriteStream(target);
          await pipeline(async function* () {
            for await (const chunk of body) {
              hash.update(chunk);
              done += chunk.length;
              progress.update(`Pobieram… ${bytes(done)} z ${bytes(total)}`);
              yield chunk;
            }
          }, out);
          received.set(entry.path, {
            exec: (entry.mode & 0o111) !== 0,
            changedOnServer: hash.digest('hex') !== file.sha256,
          });
        });
      } catch (error) {
        source.destroy();
        gunzip.destroy();
        await piping;
        throw error;
      }
      // The archive ends with padding the tar reader does not read.
      gunzip.resume();
      const failed = await piping;
      if (failed) throw failed;
    }
    const missing = wanted.filter((file) => !received.has(file.path));
    if (missing.length) {
      throw new CliError(
        `Nie dostałem ${files(missing.length)} (${sample(missing.map((f) => f.path))}). Spróbuj ponownie.`,
      );
    }

    // Everything arrived: only now touch the project files.
    for (const file of wanted) {
      const target = join(root, file.path);
      await mkdir(dirname(target), { recursive: true });
      const current = await lstat(target).catch(() => null);
      if (current?.isDirectory()) {
        throw new CliError(
          `W tym folderze ${file.path} jest katalogiem; zmień jego nazwę i spróbuj ponownie.`,
        );
      }
      await rename(join(staging, file.path), target);
      if (process.platform !== 'win32' && received.get(file.path)!.exec) await chmod(target, 0o755);
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(
      `Pobieranie przerwane: ${(error as Error).message}. Ten folder się nie zmienił.`,
    );
  } finally {
    progress.stop();
    await rm(staging, { recursive: true, force: true });
    await rm(join(root, '.hypergrid', 'pull'), { recursive: true, force: true }).catch(
      () => undefined,
    );
  }

  let linked = false;
  if (!config && entries.length === 0) {
    await writeProject({
      $schema: 'https://get.hypergrid.pl/cli/schema.json',
      server: server.identifier,
      restartAfterDeploy: true,
    });
    linked = true;
  }

  const changedOnServer = [...received]
    .filter(([, value]) => value.changedOnServer)
    .map(([p]) => p);
  if (options.json) {
    return json({
      server: server.identifier,
      downloaded: wanted.length,
      bytes: total,
      changedDuringPull: changedOnServer,
      linked,
    });
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1).replace('.', ',');
  ok(`Pobrano ${files(wanted.length)} (${bytes(total)}, ${seconds} s).`);
  if (changedOnServer.length) {
    info(
      c.dim(
        `Zmieniły się na serwerze w trakcie pobierania (masz najnowsze): ${sample(changedOnServer)}`,
      ),
    );
  }
  if (linked)
    info(c.dim(`Folder połączony z ${server.name} (${CONFIG_FILE}). Teraz: hg dev albo hg deploy`));
}
