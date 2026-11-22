import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { CliError, EXIT, request, type Server } from '../api.js';
import {
  assertProjectFolder,
  CONFIG_FILE,
  planClean,
  planDeploy,
  readProject,
  scanProject,
  secretLooking,
  writeProject,
  type DeployPlan,
  type ProjectConfig,
  type RemoteFile,
} from '../project.js';
import { resolveServer, shortId } from '../resolve.js';
import { tarGz } from '../tar.js';
import {
  bytes,
  c,
  confirm,
  files,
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
import { power } from './server.js';
import { createBackup } from './backup.js';

interface Deployment {
  id: string;
  state: string;
  device: string;
  message: string | null;
  filesPlanned: number;
  deletesPlanned: number;
  filesWritten: number;
  filesDeleted: number;
  bytes: number;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  rolledBackAt: string | null;
}

/** Deletions this large look like a wrong folder, not a cleanup. */
const SUSPICIOUS_DELETES = 20;

export async function link(options: Options) {
  const existing = await readProject();
  const server = await resolveServer(options.server);
  const config: ProjectConfig = existing
    ? { ...existing, server: server.identifier }
    : {
        $schema: 'https://get.hypergrid.pl/cli/schema.json',
        server: server.identifier,
        restartAfterDeploy: true,
      };
  await writeProject(config);
  if (options.json) return json(config);
  ok(`Ten folder jest połączony z ${c.bold(server.name)} (${shortId(server)}).`);
  info(c.dim(`Zapisano ${CONFIG_FILE}. Teraz: hg deploy`));
}

export async function unlink(options: Options) {
  const existing = await readProject();
  if (!existing) {
    if (options.json) return json({ unlinked: false });
    info('Ten folder nie był połączony z serwerem.');
    return;
  }
  await rm(join(process.cwd(), CONFIG_FILE), { force: true });
  if (options.json) return json({ unlinked: true });
  ok(`Usunięto ${CONFIG_FILE}. Pliki na serwerze zostały bez zmian.`);
}

/** The server for this folder: `--server`, `hypergrid.json`, or a question that can save the link. */
export async function projectServer(
  options: Options,
  config: ProjectConfig | null,
): Promise<Server> {
  const server = await resolveServer(options.server ?? config?.server);
  if (!config && !options.server && interactive() && !options.yes) {
    if (await confirm(`Połączyć ten folder z ${server.name}? (zapisze ${CONFIG_FILE})`)) {
      await writeProject({
        $schema: 'https://get.hypergrid.pl/cli/schema.json',
        server: server.identifier,
        restartAfterDeploy: true,
      });
      info(c.dim(`Zapisano ${CONFIG_FILE}; następnym razem nie zapytam.`));
    }
  }
  return server;
}

async function preparePlan(options: Options) {
  const root = process.cwd();
  await assertProjectFolder(root);
  const config = await readProject(root);
  const server = await projectServer(options, config);
  if (server.state !== 'installed') {
    throw new CliError(`Serwer ${server.name} nie jest gotowy (${server.state}).`, EXIT.conflict);
  }

  const spin = spinner(`Porównuję z ${server.name}…`);
  try {
    const [scan, remote] = await Promise.all([
      scanProject(root, config),
      request<{ files: RemoteFile[] }>(`servers/${server.identifier}/files/manifest`, {
        method: 'POST',
        body: {},
      }),
    ]);
    const plan = options.clean ? planClean(scan, remote.files) : planDeploy(scan, remote.files);
    return {
      root,
      config,
      server,
      scan,
      plan,
      remote: remote.files,
      remoteCount: remote.files.length,
    };
  } finally {
    spin.stop();
  }
}

function sample(paths: string[], limit = 4) {
  const shown = paths.slice(0, limit).join(', ');
  return paths.length > limit ? `${shown} … (+${paths.length - limit})` : shown;
}

function printPlan(plan: DeployPlan, verbose: boolean, keepDeleted = false) {
  const line = (symbol: string, count: number, label: string, paths: string[]) => {
    if (!count) return;
    info(`  ${symbol} ${String(count).padStart(4)} ${label.padEnd(12)} ${c.dim(sample(paths))}`);
  };
  line(
    c.green('+'),
    plan.created.length,
    'nowe',
    plan.created.map((file) => file.path),
  );
  line(
    c.yellow('~'),
    plan.changed.length,
    'zmienione',
    plan.changed.map((file) => file.path),
  );
  if (keepDeleted) {
    line(c.dim('·'), plan.deleted.length, 'tylko na serwerze, zostają (--no-delete)', plan.deleted);
  } else {
    line(c.red('-'), plan.deleted.length, 'do usunięcia', plan.deleted);
  }
  info(`  ${c.dim('=')} ${String(plan.unchanged).padStart(4)} bez zmian`);
  if (plan.kept.length) {
    info(c.dim(`  chronione (keep), nie nadpisuję: ${sample(plan.kept)}`));
  }
  if (verbose) {
    for (const file of plan.created) info(c.green(`    + ${file.path}`));
    for (const file of plan.changed) info(c.yellow(`    ~ ${file.path}`));
    for (const path of plan.deleted) info(c.red(`    - ${path}`));
  }
}

export async function diff(options: Options) {
  const { plan, scan, server } = await preparePlan(options);
  if (options.json) {
    return json({
      server: server.identifier,
      created: plan.created.map((file) => file.path),
      changed: plan.changed.map((file) => file.path),
      deleted: plan.deleted,
      unchanged: plan.unchanged,
      kept: plan.kept,
      ignored: scan.ignored,
      bytes: plan.bytes,
    });
  }
  info(`${c.bold(server.name)} ${c.dim(`(${shortId(server)})`)}`);
  printPlan(plan, true);
  if (scan.ignored.length) info(c.dim(`  pomijane (ignore): ${sample(scan.ignored, 6)}`));
  if (scan.links.length) info(c.dim(`  linki symboliczne (nie wysyłam): ${sample(scan.links)}`));
  info(c.dim(`Do wysłania: ${bytes(plan.bytes)}`));
}

/** Decides which of the planned deletions go ahead. */
async function confirmDeletes(plan: DeployPlan, server: Server, total: number, options: Options) {
  if (!plan.deleted.length) return [];
  if (options.noDelete) return [];
  const suspicious =
    plan.deleted.length > SUSPICIOUS_DELETES || plan.deleted.length > Math.max(4, total * 0.25);

  if (options.yes) return plan.deleted;
  if (!interactive()) {
    warn(
      `Na serwerze ${plan.deleted.length === 1 ? 'jest 1 plik' : `są ${files(plan.deleted.length)}`} spoza tego folderu; zostawiam (usuwanie: hg deploy --yes).`,
    );
    return [];
  }
  info('');
  info(
    `Na serwerze ${plan.deleted.length === 1 ? 'jest 1 plik' : `są ${files(plan.deleted.length)}`}, których nie ma w tym folderze:`,
  );
  for (const path of plan.deleted.slice(0, 15)) info(c.red(`  - ${path}`));
  if (plan.deleted.length > 15) info(c.dim(`  … i ${plan.deleted.length - 15} więcej (hg diff)`));
  if (suspicious) {
    warn('To dużo plików. Czy na pewno jesteś w dobrym folderze?');
    return (await typedName(server.name)) ? plan.deleted : [];
  }
  return (await confirm('Usunąć je z serwera? (poprzednie wersje trafią do migawki, hg rollback)'))
    ? plan.deleted
    : [];
}

/** A full backup before `--clean`; waits until the node reports it. */
async function backupFirst(server: Server) {
  const backup = await createBackup(
    server,
    `Przed hg deploy --clean ${new Date().toLocaleString('pl-PL', { dateStyle: 'short', timeStyle: 'short' })}`,
    'Kopia zapasowa się nie udała, więc nic nie wyczyściłem. Sprawdź kopie w panelu.',
  );
  return backup.name;
}

/** `--clean` always needs the server name typed in, or `--yes` off a terminal. */
async function confirmClean(plan: DeployPlan, server: Server, options: Options) {
  if (!options.json) {
    info('');
    info(
      `${c.bold('--clean')}: wyślę od nowa ${files(plan.created.length + plan.changed.length)} i usunę z serwera ${files(plan.deleted.length)}.`,
    );
    for (const path of plan.deleted.slice(0, 15)) info(c.red(`  - ${path}`));
    if (plan.deleted.length > 15) info(c.dim(`  … i ${plan.deleted.length - 15} więcej (hg diff)`));
    info(c.dim('Przed czyszczeniem zrobię pełną kopię zapasową. Dane bota (keep) i .env zostają.'));
  }
  if (options.dryRun) return;
  if (options.yes) return;
  if (!interactive()) {
    throw new CliError('hg deploy --clean bez terminala wymaga --yes.', EXIT.usage);
  }
  if (!(await typedName(server.name))) {
    throw new CliError('Nazwa się nie zgadza; nic nie zmieniłem.', EXIT.usage);
  }
}

export async function deploy(options: Options) {
  const { root, config, server, scan, plan, remote, remoteCount } = await preparePlan(options);
  const uploads = [...plan.created, ...plan.changed];
  const remoteHash = new Map(remote.map((file) => [file.path, file.sha256]));
  const scanUnchanged = new Set(
    scan.files.filter((file) => remoteHash.get(file.path) === file.sha256).map((f) => f.path),
  );

  if (!options.json) {
    info(`${c.bold(server.name)} ${c.dim(`(${shortId(server)})`)}`);
    if (options.clean) {
      info(c.dim(`  wysyłam wszystko: ${files(uploads.length)}`));
      if (plan.kept.length) info(c.dim(`  zostają na serwerze: ${sample(plan.kept)}`));
    } else {
      printPlan(plan, false, options.noDelete);
    }
    if (plan.bytes) info(c.dim(`Do wysłania: ${bytes(plan.bytes)}`));
  }
  if (uploads.some((file) => file.path === '.env')) {
    warn('Wysyłam .env (sekrety bota). Trzymaj go poza Gitem.');
  }
  const secrets = secretLooking(uploads);
  if (secrets.length)
    warn(`Te pliki wyglądają na klucze: ${secrets.join(', ')}. Na pewno chcesz je wysłać?`);

  if (options.clean) await confirmClean(plan, server, options);
  const deletes = options.clean
    ? plan.deleted
    : await confirmDeletes(plan, server, Math.max(remoteCount, 1), options);
  if (!uploads.length && !deletes.length) {
    if (options.json) return json({ server: server.identifier, deployment: null });
    ok('Serwer ma już wszystko aktualne. Nic do wysłania.');
    return;
  }
  if (options.dryRun) {
    if (options.json) {
      return json({
        server: server.identifier,
        upload: uploads.map((file) => file.path),
        delete: deletes,
        bytes: plan.bytes,
      });
    }
    info(c.dim('--dry-run: nic nie wysłałem.'));
    return;
  }

  let backupName: string | null = null;
  if (options.clean) {
    backupName = await backupFirst(server);
    if (!options.json) ok(`Kopia zapasowa gotowa: ${backupName}.`);
  }

  const { deployment } = await request<{ deployment: Deployment }>(
    `servers/${server.identifier}/deployments`,
    {
      body: {
        files: uploads.map(({ path, size, sha256, exec }) => ({ path, size, sha256, exec })),
        delete: deletes,
        ...(options.message || options.clean
          ? { message: options.message ?? 'hg deploy --clean' }
          : {}),
      },
    },
  );

  const started = Date.now();
  const total = plan.bytes;
  let sent = 0;
  const spin = spinner('Wysyłam…');
  let applied: Deployment;
  try {
    const archive = uploads.length
      ? tarGz(root, uploads, (n) => {
          sent += n;
          spin.update(`Wysyłam… ${bytes(sent)} z ${bytes(total)}`);
        })
      : null;
    ({ deployment: applied } = await request<{ deployment: Deployment }>(
      `servers/${server.identifier}/deployments/${deployment.id}/apply`,
      archive
        ? {
            stream: { body: archive, contentType: 'application/gzip' },
            timeoutMs: 15 * 60 * 1000,
          }
        : { body: {}, timeoutMs: 5 * 60 * 1000 },
    ));
  } finally {
    spin.stop();
  }

  const seconds = ((Date.now() - started) / 1000).toFixed(1).replace('.', ',');
  if (options.json) {
    json({ server: server.identifier, deployment: applied, backup: backupName });
  } else {
    ok(
      `Wysłano i sprawdzono sumy kontrolne: ${files(applied.filesWritten)}` +
        (applied.filesDeleted ? `, usunięto ${files(applied.filesDeleted)}` : '') +
        ` (${seconds} s).`,
    );
    // With --clean every file is resent, so only a real change is worth a word.
    const deps = uploads
      .filter((file) => !scanUnchanged.has(file.path))
      .find((file) =>
        ['package.json', 'package-lock.json', 'requirements.txt', 'pyproject.toml'].includes(
          file.path,
        ),
      );
    if (deps) info(c.dim(`${deps.path} się zmienił: serwer zainstaluje zależności przy starcie.`));
  }

  const restart = !options.noRestart && config?.restartAfterDeploy !== false;
  if (restart) {
    await restartAfter(server, options);
  } else if (!options.json) {
    info(c.dim('Bez restartu (--no-restart). Uruchom ponownie: hg restart'));
  }
  if (!options.json) info(c.dim('Cofniesz to wdrożenie komendą: hg rollback'));
}

/**
 * Restart through the console, which waits for the bot to come back. A CI
 * token has no console access; it asks the API to restart instead.
 */
async function restartAfter(server: Server, options: Options) {
  try {
    await power('restart', { ...options, server: server.identifier });
  } catch (error) {
    if (!(error instanceof CliError) || error.exitCode !== EXIT.forbidden) throw error;
    await request(`servers/${server.identifier}/deployments/restart`, { body: {} });
    if (!options.json) ok(`Wysłano restart ${c.bold(server.name)}.`);
  }
}

function when(value: string) {
  return new Date(value).toLocaleString('pl-PL', { dateStyle: 'short', timeStyle: 'short' });
}

const STATE_LABEL: Record<string, string> = {
  done: c.green('wdrożone'),
  failed: c.red('błąd'),
  applying: c.yellow('w toku'),
  rolled_back: c.dim('cofnięte'),
};

export async function deploys(options: Options) {
  const config = await readProject();
  const server = await resolveServer(options.server ?? config?.server);
  const { deployments } = await request<{ deployments: Deployment[] }>(
    `servers/${server.identifier}/deployments`,
  );
  if (options.json) return json(deployments);
  if (!deployments.length) {
    info(`${server.name}: jeszcze nie było wdrożeń. Wyślij pliki: hg deploy`);
    return;
  }
  table(
    ['KIEDY', 'STAN', 'PLIKI', 'USUNIĘTE', 'ROZMIAR', 'Z', 'OPIS'],
    deployments.map((row) => [
      when(row.createdAt),
      STATE_LABEL[row.state] ?? row.state,
      String(row.filesWritten || row.filesPlanned),
      String(row.filesDeleted || row.deletesPlanned),
      bytes(row.bytes),
      row.device,
      row.error ? c.red(row.error.slice(0, 60)) : (row.message ?? ''),
    ]),
  );
}

export async function rollback(options: Options) {
  const config = await readProject();
  const server = await resolveServer(options.server ?? config?.server);
  if (!options.yes) {
    if (!interactive()) {
      throw new CliError('Potwierdź cofnięcie: hg rollback --yes', EXIT.usage);
    }
    if (!(await confirm(`Cofnąć ostatnie wdrożenie na ${server.name}?`))) {
      info('Nic nie zmieniłem.');
      return;
    }
  }
  const result = await request<{ deployment: Deployment; restored: number; removed: number }>(
    `servers/${server.identifier}/deployments/rollback`,
    { body: {} },
  );
  if (options.json) {
    json(result);
  } else {
    ok(
      `Cofnięto wdrożenie z ${when(result.deployment.createdAt)}: przywrócono ${files(result.restored)}, usunięto ${files(result.removed)}.`,
    );
  }
  if (!options.noRestart && config?.restartAfterDeploy !== false) {
    await restartAfter(server, options);
  }
}
