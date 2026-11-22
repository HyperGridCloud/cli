import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { CliError, EXIT, polish, request, type Server } from '../api.js';
import { readProject } from '../project.js';
import { resolveServer, shortId } from '../resolve.js';
import {
  bytes,
  c,
  choose,
  confirm,
  files,
  info,
  interactive,
  json,
  ok,
  secret,
  spinner,
  typedName,
  warn,
} from '../ui.js';
import type { Options } from '../options.js';

/**
 * `hg transfer`: moves a bot from another host over SFTP, like the panel's
 * transfer wizard. The SFTP login goes to the API for this one transfer and is
 * never stored, here or there.
 */

type Kind = 'node' | 'python' | 'unknown';
interface Skipped {
  path: string;
  reason: 'dependencies' | 'link' | 'special' | 'name';
}
interface Inspection {
  home: string;
  directory: string;
  entries: { name: string; type: string; size: number }[];
  project: { kind: Kind; markers: string[] };
  candidates: { path: string; kind: Kind }[];
  totals: {
    files: number;
    bytes: number;
    skipped: number;
    limit: 'too_large' | 'too_many_files' | null;
  };
  skipped: Skipped[];
  diskLimitBytes: number;
  fitsDisk: boolean;
}
interface Job {
  id: string;
  state: 'connecting' | 'downloading' | 'uploading' | 'done' | 'failed' | 'cancelled';
  mode: 'merge' | 'clean';
  files: { done: number; total: number };
  bytes: { done: number; total: number };
  skipped: { count: number; sample: Skipped[] };
  project: Kind;
  error: string | null;
}

const KIND: Record<Kind, string> = {
  node: 'Node.js',
  python: 'Python',
  unknown: 'nie rozpoznano projektu',
};
const REASON: Record<Skipped['reason'], string> = {
  dependencies: 'zależności (serwer zainstaluje je sam)',
  link: 'link symboliczny',
  special: 'plik specjalny',
  name: 'niedozwolona nazwa',
};
const STATE: Record<Job['state'], string> = {
  connecting: 'Łączę ze starym hostingiem',
  downloading: 'Pobieram ze starego hostingu',
  uploading: 'Wgrywam na serwer',
  done: 'Gotowe',
  failed: 'Błąd',
  cancelled: 'Anulowano',
};

export const STATEMENT =
  'Oświadczam, że mam prawo dostępu do tego serwera i do plików, które przenoszę (to moje konto ' +
  'albo mam zgodę właściciela). Rozumiem, że HyperGrid użyje tych danych tylko raz, do pobrania ' +
  'plików, i ich nie zapisze.';

async function ask(question: string, fallback?: string): Promise<string> {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = (
      await rl.question(fallback ? `${question} [${fallback}]: ` : `${question}: `)
    ).trim();
    return answer || fallback || '';
  } finally {
    rl.close();
  }
}

async function readStdin(): Promise<string> {
  let data = '';
  for await (const chunk of stdin) data += chunk;
  return data.replace(/\r?\n$/, '');
}

function printInspection(found: Inspection) {
  info(
    `Folder: ${c.bold(found.directory)} · ${KIND[found.project.kind]}${found.project.markers.length ? ` (${found.project.markers.join(', ')})` : ''}`,
  );
  info(
    `  ${files(found.totals.files)}, ${bytes(found.totals.bytes)}` +
      (found.totals.skipped ? c.dim(` · pominę ${found.totals.skipped}`) : ''),
  );
  const shown = found.skipped.slice(0, 5);
  for (const item of shown) info(c.dim(`    pominę ${item.path}: ${REASON[item.reason]}`));
  if (found.totals.limit === 'too_many_files') warn('Za dużo plików do przeniesienia naraz.');
  if (found.totals.limit === 'too_large' || !found.fitsDisk) {
    warn(`To się nie zmieści na dysku pakietu (${bytes(found.diskLimitBytes)}).`);
  }
}

export async function transfer(options: Options) {
  const config = await readProject();
  const server: Server = await resolveServer(options.server ?? config?.server);
  if (server.state !== 'installed') {
    throw new CliError(`Serwer ${server.name} nie jest gotowy (${server.state}).`, EXIT.conflict);
  }
  const tty = interactive();
  if (!tty && !options.yes) {
    throw new CliError(
      'Bez terminala podaj --host, --user, --password-stdin i --yes (akceptacja oświadczenia).',
      EXIT.usage,
    );
  }
  if (!tty && (!options.host || !options.user || !options.passwordStdin)) {
    throw new CliError('Bez terminala wymagane są --host, --user i --password-stdin.', EXIT.usage);
  }

  info(`Przenosiny na ${c.bold(server.name)} (${shortId(server)}) z innego hostingu przez SFTP.`);
  info(c.dim('Dane logowania trafią tylko do tego jednego transferu; nikt ich nie zapisuje.'));
  const host = options.host ?? (await ask('Adres starego serwera (IP albo domena)'));
  const port = Number(options.port ?? (tty ? await ask('Port SFTP', '22') : '22'));
  const username = options.user ?? (await ask('Login'));
  const password = options.passwordStdin ? await readStdin() : await secret('Hasło: ');
  if (!host || !username || !password)
    throw new CliError('Podaj adres, login i hasło.', EXIT.usage);
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw new CliError('Zły port.', EXIT.usage);
  const source = { host, port, username, password };

  const inspect = async (directory?: string) => {
    const spin = spinner(`Sprawdzam ${host}…`);
    try {
      return await request<Inspection>(`servers/${server.identifier}/transfers/inspect`, {
        body: { source, ...(directory ? { directory } : {}) },
        timeoutMs: 120_000,
      });
    } finally {
      spin.stop();
    }
  };

  let found = await inspect(options.dir);
  // Several bot folders on the old host: pick one (the panel does the same).
  if (!options.dir && found.candidates.length > 1 && tty) {
    const index = await choose(
      'Znalazłem kilka projektów. Który przenieść?',
      found.candidates.map((item) => `${item.path} (${KIND[item.kind]})`),
    );
    const picked = found.candidates[index]!.path;
    if (picked !== found.directory) found = await inspect(picked);
  } else if (
    !options.dir &&
    found.candidates.length === 1 &&
    found.candidates[0]!.path !== found.directory
  ) {
    found = await inspect(found.candidates[0]!.path);
  }
  if (!options.json) printInspection(found);
  if (found.totals.limit || !found.fitsDisk) {
    throw new CliError(
      'Nie przenoszę: za dużo danych. Wybierz mniejszy folder (--dir).',
      EXIT.conflict,
    );
  }
  if (found.project.kind === 'unknown' && tty && !options.yes) {
    if (
      !(await confirm('To nie wygląda na bota (brak package.json, .js, .py). Przenieść mimo to?'))
    ) {
      info('Nic nie przeniosłem.');
      return;
    }
  }

  const mode = options.clean ? 'clean' : 'merge';
  if (tty && !options.yes) {
    info('');
    info(
      mode === 'clean'
        ? c.yellow(`Tryb: wyczyść ${server.name} i wgraj (obecne pliki zostaną usunięte).`)
        : 'Tryb: dodaj i nadpisz (pliki o tych samych nazwach zostaną zastąpione, reszta zostaje).',
    );
    info(c.dim(STATEMENT));
    if (!(await confirm('Potwierdzasz oświadczenie i zaczynamy?'))) {
      info('Nic nie przeniosłem.');
      return;
    }
    if (mode === 'clean' && !(await typedName(server.name))) {
      throw new CliError('Nazwa się nie zgadza; nic nie zmieniłem.', EXIT.usage);
    }
  } else if (!options.json) {
    info(c.dim(`--yes: akceptuję oświadczenie: ${STATEMENT}`));
  }

  let { transfer: job } = await request<{ transfer: Job }>(
    `servers/${server.identifier}/transfers`,
    {
      body: {
        source,
        directory: found.directory,
        mode,
        ...(mode === 'clean' ? { confirmName: server.name } : {}),
        accepted: true,
      },
      timeoutMs: 60_000,
    },
  );

  let cancelling = false;
  const onInterrupt = () => {
    if (cancelling) return;
    cancelling = true;
    warn('Anuluję transfer…');
    void request(`servers/${server.identifier}/transfers/current/cancel`, { body: {} }).catch(
      () => undefined,
    );
  };
  process.on('SIGINT', onInterrupt);
  const spin = spinner('Łączę…');
  try {
    while (!['done', 'failed', 'cancelled'].includes(job.state)) {
      spin.update(
        `${STATE[job.state]}… ${job.files.done}/${job.files.total} plików, ${bytes(job.bytes.done)} z ${bytes(job.bytes.total)}`,
      );
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      ({ transfer: job } = await request<{ transfer: Job }>(
        `servers/${server.identifier}/transfers/current`,
      ));
    }
  } finally {
    spin.stop();
    process.off('SIGINT', onInterrupt);
  }

  if (options.json) return json(job);
  if (job.state === 'done') {
    ok(`Przeniesiono ${files(job.files.done)} (${bytes(job.bytes.done)}) na ${server.name}.`);
    for (const item of job.skipped.sample.slice(0, 5))
      info(c.dim(`  pominięto ${item.path}: ${REASON[item.reason]}`));
    if (job.skipped.count > 5) info(c.dim(`  … i ${job.skipped.count - 5} więcej`));
    info(c.dim('Uruchom bota: hg start · logi: hg logs -f'));
    return;
  }
  if (job.state === 'cancelled') throw new CliError('Transfer anulowany.', EXIT.conflict);
  throw new CliError(`Transfer się nie udał: ${job.error ? polish(job.error) : 'nieznany błąd'}`);
}
