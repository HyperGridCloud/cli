import { createInterface } from 'node:readline';
import { stdin, stdout } from 'node:process';
import { CliError, EXIT, listServers, type Server } from '../api.js';
import { resolveServer, shortId } from '../resolve.js';
import { openConsole, type PowerState, type Stats } from '../socket.js';
import { bytes, c, duration, fail, info, json, ok, spinner, table, warn } from '../ui.js';
import type { Options } from '../options.js';

const STATE: Record<PowerState, string> = {
  running: c.green('● działa'),
  starting: c.yellow('● uruchamia się'),
  stopping: c.yellow('● zatrzymuje się'),
  offline: c.dim('○ wyłączony'),
};

const SETUP: Partial<Record<Server['state'], string>> = {
  installing: c.yellow('instaluje się'),
  suspended: c.red('wstrzymany (brak płatności)'),
  failed: c.red('błąd instalacji'),
  deleting: c.dim('usuwany'),
};

export async function servers(options: Options) {
  const list = await listServers();
  if (options.json) return json(list);
  if (list.length === 0) {
    info('Nie masz jeszcze żadnego serwera. Kup go w panelu → Sklep.');
    return;
  }
  table(
    ['NAZWA', 'ID', 'STAN', 'RAM', 'DYSK', 'CPU'],
    list.map((server) => [
      c.bold(server.name),
      shortId(server),
      SETUP[server.state] ?? 'gotowy',
      `${server.memory} MB`,
      `${(server.disk / 1024).toFixed(1).replace('.', ',')} GB`,
      `${server.cpuLimit}%`,
    ]),
  );
  info(c.dim('\nStan na żywo: hg status <nazwa>'));
}

/** Connects, waits for the first status (and stats when running), closes. */
async function snapshot(server: Server): Promise<{ state: PowerState; stats: Stats | null }> {
  let state: PowerState | null = null;
  let stats: Stats | null = null;
  let error: string | null = null;
  const connection = await openConsole(server.identifier, {
    onReady: () => connection.send('send stats'),
    onStatus: (next) => {
      state = next;
    },
    onStats: (next) => {
      stats = next;
      if (next.state) state = next.state;
    },
    onError: (text) => {
      error = text;
    },
  });
  const started = Date.now();
  while (Date.now() - started < 6000) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (error) break;
    // Wings sends no stats for a stopped server, so the status alone will do.
    if (state && (stats || state === 'offline')) break;
  }
  connection.close();
  if (error) throw new CliError(`Serwer odrzucił połączenie: ${error}`);
  return { state: state ?? 'offline', stats };
}

export async function status(options: Options) {
  const server = await resolveServer(options.server);
  if (server.state !== 'installed') {
    if (options.json) return json({ server, state: server.state });
    info(`${c.bold(server.name)}  ${SETUP[server.state] ?? server.state}`);
    return;
  }
  const spin = spinner('Łączę z serwerem…');
  let result: Awaited<ReturnType<typeof snapshot>>;
  try {
    result = await snapshot(server);
  } finally {
    spin.stop();
  }
  if (options.json) return json({ server, ...result });

  const { state, stats } = result;
  info(`${c.bold(server.name)} ${c.dim(`(${shortId(server)})`)}  ${STATE[state]}`);
  if (stats && state !== 'offline') {
    const limit = stats.memoryLimit || server.memory * 1024 * 1024;
    info(`  CPU     ${stats.cpu.toFixed(1).replace('.', ',')}% z ${server.cpuLimit}%`);
    info(`  RAM     ${bytes(stats.memory)} z ${bytes(limit)}`);
    info(`  Dysk    ${bytes(stats.disk)} z ${bytes(server.disk * 1024 * 1024)}`);
    info(`  Działa  ${duration(stats.uptime)}`);
  }
}

type PowerAction = 'start' | 'stop' | 'restart' | 'kill';

const POWER_TEXT: Record<PowerAction, { doing: string; done: string; target: PowerState | null }> =
  {
    start: { doing: 'Uruchamiam', done: 'Uruchomiono', target: 'running' },
    stop: { doing: 'Zatrzymuję', done: 'Zatrzymano', target: 'offline' },
    restart: { doing: 'Restartuję', done: 'Zrestartowano', target: 'running' },
    kill: { doing: 'Wyłączam siłowo', done: 'Wyłączono', target: 'offline' },
  };

export async function power(action: PowerAction, options: Options) {
  const server = await resolveServer(options.server);
  if (server.state !== 'installed') {
    throw new CliError(
      `Serwer ${server.name} jest teraz ${SETUP[server.state] ?? server.state}.`,
      EXIT.conflict,
    );
  }
  const text = POWER_TEXT[action];
  const spin = spinner(`${text.doing} ${server.name}…`);
  let state: PowerState | null = null;
  let sawChange = action === 'kill';
  let error: string | null = null;
  const lines: string[] = [];

  // If the console cannot be opened, the spinner must not keep the process alive.
  const connection = await openConsole(server.identifier, {
    onReady: () => connection.send('set state', [action]),
    onStatus: (next) => {
      if (next !== state) {
        if (state !== null) sawChange = true;
        state = next;
      }
      spin.update(`${text.doing} ${server.name}… (${next})`);
    },
    onOutput: (line) => lines.push(line),
    onError: (message) => {
      error = message;
    },
  }).catch((failure: unknown) => {
    spin.stop();
    throw failure;
  });

  const started = Date.now();
  const timeout = action === 'stop' ? 45_000 : 30_000;
  while (Date.now() - started < timeout) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (error) break;
    if (action === 'kill' && Date.now() - started > 1500) break;
    if (sawChange && state === text.target) break;
    // A restart passes through stopping/offline; `start` on a running bot changes nothing.
    if (action === 'start' && state === 'running' && Date.now() - started > 2000) break;
  }
  spin.stop();
  connection.close();

  if (error) throw new CliError(`Nie udało się: ${error}`);
  if (options.json) return json({ server: server.identifier, action, state });
  if (state === text.target) {
    ok(`${text.done} ${c.bold(server.name)}.`);
  } else {
    warn(`Polecenie wysłane; ${server.name} jest teraz: ${state ?? 'nieznany'}.`);
    if (lines.length) {
      info(c.dim('Ostatnie linie konsoli:'));
      for (const line of lines.slice(-8)) info(`  ${line}`);
    }
    info(c.dim('Podgląd na żywo: hg logs -f'));
  }
}

/** Prints the recent console history; with `-f` keeps streaming and reconnects. */
export async function logs(options: Options) {
  const server = await resolveServer(options.server);
  let lastLine = Date.now();
  let ready = false;
  let closed = false;
  let attempt = 0;

  const print = (line: string) => {
    lastLine = Date.now();
    if (options.json) stdout.write(`${JSON.stringify({ line })}\n`);
    else stdout.write(`${line}\n`);
  };

  const connect = async (history: boolean) => {
    const connection = await openConsole(server.identifier, {
      onReady: () => {
        ready = true;
        attempt = 0;
        if (history) connection.send('send logs');
      },
      onOutput: print,
      onStatus: (state) => {
        if (options.follow && !options.json) info(c.dim(`— ${STATE[state]} —`));
      },
      onSystem: (text) => {
        if (options.follow && !options.json) info(c.dim(`[HyperGrid] ${text}`));
      },
      onError: (text) => fail(`Konsola: ${text}`),
      onClose: () => {
        if (!options.follow || closed) return;
        const delay = Math.min(1000 * 2 ** attempt, 30_000);
        attempt += 1;
        setTimeout(() => {
          void connect(false).catch(() => undefined);
        }, delay);
      },
    });
    return connection;
  };

  const connection = await connect(true);
  if (options.follow) {
    if (!options.json) info(c.dim(`Logi ${server.name} na żywo. Ctrl+C kończy.`));
    await new Promise<void>((resolve) => {
      process.once('SIGINT', () => {
        closed = true;
        connection.close();
        resolve();
      });
    });
    return;
  }

  // History arrives right after `send logs`; stop once it has gone quiet.
  const started = Date.now();
  while (Date.now() - started < 8000) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (ready && Date.now() - lastLine > 700 && Date.now() - started > 1200) break;
  }
  closed = true;
  connection.close();
}

/** Interactive console: output streams in, typed lines go to the bot. */
export async function consoleCommand(options: Options) {
  const server = await resolveServer(options.server);
  if (!stdin.isTTY) {
    throw new CliError('Konsola wymaga terminala. Do skryptów użyj `hg logs`.', EXIT.usage);
  }
  const rl = createInterface({ input: stdin, output: stdout, prompt: c.cyan('> ') });
  const print = (text: string) => {
    stdout.write('\r\u001b[K');
    stdout.write(`${text}\n`);
    rl.prompt(true);
  };
  let closing = false;

  const connection = await openConsole(server.identifier, {
    onReady: () => connection.send('send logs'),
    onOutput: print,
    onStatus: (state) => print(c.dim(`— ${STATE[state]} —`)),
    onSystem: (text) => print(c.dim(`[HyperGrid] ${text}`)),
    onError: (text) => print(c.red(`Konsola: ${text}`)),
    onClose: () => {
      if (!closing) {
        print(c.yellow('Połączenie zamknięte. Uruchom `hg console` ponownie.'));
        rl.close();
      }
    },
  });

  info(c.dim(`Konsola ${server.name}. Wpisz komendę dla bota; .exit albo Ctrl+C kończy.`));
  rl.prompt();
  await new Promise<void>((resolve) => {
    rl.on('line', (line) => {
      const value = line.trim();
      if (value === '.exit') {
        rl.close();
        return;
      }
      if (value) connection.send('send command', [value]);
      rl.prompt();
    });
    rl.on('close', () => {
      closing = true;
      connection.close();
      resolve();
    });
  });
}
