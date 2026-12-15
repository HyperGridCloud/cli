import { parseArgs } from 'node:util';
import { CliError, EXIT } from './api.js';
import { login, logout, whoami } from './commands/account.js';
import { deploy, deploys, diff, link, rollback, unlink } from './commands/deploy.js';
import { connectCommand } from './commands/connect.js';
import { dbCommand } from './commands/database.js';
import { backupCommand } from './commands/backup.js';
import { dev } from './commands/dev.js';
import { filesCommand } from './commands/files.js';
import { transfer } from './commands/transfer.js';
import { pull } from './commands/pull.js';
import { consoleCommand, logs, power, servers, status } from './commands/server.js';
import type { Options } from './options.js';
import { c, fail, info } from './ui.js';
import { startUpdateNotice, update } from './update.js';
import { VERSION } from './version.js';

const HELP = `${c.bold('hg')} — HyperGrid w terminalu ${c.dim(`(wersja ${VERSION})`)}

${c.bold('Konto')}
  hg login                 logowanie przez przeglądarkę (kod w panelu)
  hg login --token hgp_…   logowanie tokenem (CI, serwery)
  hg logout                wylogowanie i odwołanie tokenu
  hg whoami                kto jest zalogowany
  hg update                zaktualizuj CLI (--dry-run: tylko sprawdź)

${c.bold('Serwery')}
  hg servers               lista Twoich serwerów
  hg status [serwer]       stan, CPU, RAM, dysk, czas działania
  hg start|stop|restart|kill [serwer]
  hg logs [serwer] [-f]    logi; -f na żywo
  hg console [serwer]      konsola: wpisujesz komendy do bota

${c.bold('Wdrażanie')} ${c.dim('(w folderze bota)')}
  hg link [serwer]         połącz folder z serwerem (hypergrid.json)
  hg diff                  co się różni: nowe, zmienione, do usunięcia
  hg deploy                wyślij tylko zmienione pliki i zrestartuj
      --dry-run            pokaż plan, nic nie wysyłaj
      --no-delete          nie usuwaj niczego na serwerze
      --no-restart         bez restartu po wysłaniu
      -m "opis"            opis w historii wdrożeń
      --clean              wyślij wszystko od nowa i usuń resztę (po kopii zapasowej)
  hg dev                   tryb roboczy: po zapisie wysyła ten plik i restartuje bota
  hg pull                  pobierz z serwera pliki, których tu nie ma albo są inne
      --all                także dane bota, logi i pliki ignorowane (.env)
  hg rollback              cofnij ostatnie wdrożenie
  hg deploys               historia wdrożeń
  hg unlink                odłącz folder

${c.bold('Pliki')} ${c.dim('(ścieżki na serwerze)')}
  hg files ls [katalog]    lista plików
  hg files cat <plik>      treść pliku tekstowego
  hg files get <plik> [cel]   pobierz plik
  hg files put <plik> [katalog]   wyślij jeden plik (do 100 MB)
  hg files mv <z> <do>     zmień nazwę albo przenieś
  hg files mkdir <katalog> utwórz katalog
  hg files rm <ścieżka>… [-r]   usuń (katalogi z -r; > 10 plików: najpierw kopia)

${c.bold('Kopie zapasowe')}
  hg backup ls             lista kopii
  hg backup create [nazwa] zrób kopię i poczekaj, aż będzie gotowa
  hg backup restore <id>   przywróć (usuwa obecne pliki; najpierw kopia obecnego stanu)
  hg backup rm <id>        usuń kopię

${c.bold('Bazy danych')} ${c.dim('(PostgreSQL serwera)')}
  hg db ls                 bazy serwera i bazy udostępnione mu przez inne
  hg db create <nazwa>     nowa baza; bot dostaje DATABASE_URL po restarcie
  hg db creds [baza]       host, użytkownik, hasło i URL
  hg db password [baza]    nowe hasło (stare przestaje działać)
  hg db tables [baza]      tabele, liczba wierszy i rozmiar
  hg db query "sql"        zapytanie (--db baza; --write pozwala zmieniać dane)
  hg db shell [baza]       konsola SQL (--write jak wyżej)
  hg db share <serwer>     udostępnij bazę innemu serwerowi (--db, --label)
  hg db unshare <serwer>   zabierz mu dostęp

${c.bold('Connect')} ${c.dim('(połączenia między Twoimi serwerami)')}
  hg connect ls            połączenia z tego serwera i do niego
  hg connect add <serwer>  ten serwer łączy się z <serwer> (--port N, --label)
  hg connect rm <nazwa>    usuń połączenie (port zamyka się od razu)
  hg connect creds         hasło i URL, gdy ten serwer to Redis albo PostgreSQL

${c.bold('Przenosiny')}
  hg transfer              przenieś bota z innego hostingu (SFTP)
      --host, --port, --user, --password-stdin, --dir, --clean   bez pytań (skrypty)

${c.bold('Opcje')}
  -s, --server <nazwa|id>  który serwer (domyślnie: hypergrid.json, jedyny albo pytanie)
  -y, --yes                bez pytań (CI); przy deploy także usuwanie plików
  --json                   wynik jako JSON (do skryptów)
  --api <adres>            inne API (domyślnie https://api.hypergrid.pl)
  --no-browser             nie otwieraj przeglądarki przy logowaniu
  -h, --help / -v, --version

Zmienne: HG_TOKEN (token zamiast logowania), HG_API_URL, HG_NO_UPDATE_CHECK, NO_COLOR.
Kody wyjścia: 0 OK, 1 błąd, 2 złe użycie, 3 brak logowania, 4 brak uprawnień, 5 konflikt.
Wkrótce: hg env (sekrety w panelu).`;

export async function run(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        server: { type: 'string', short: 's' },
        json: { type: 'boolean', default: false },
        api: { type: 'string' },
        yes: { type: 'boolean', short: 'y', default: false },
        follow: { type: 'boolean', short: 'f', default: false },
        token: { type: 'string' },
        'no-browser': { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        'no-restart': { type: 'boolean', default: false },
        'no-delete': { type: 'boolean', default: false },
        message: { type: 'string', short: 'm' },
        clean: { type: 'boolean', default: false },
        all: { type: 'boolean', default: false },
        recursive: { type: 'boolean', short: 'r', default: false },
        'no-backup': { type: 'boolean', default: false },
        host: { type: 'string' },
        port: { type: 'string' },
        user: { type: 'string' },
        'password-stdin': { type: 'boolean', default: false },
        dir: { type: 'string' },
        db: { type: 'string' },
        label: { type: 'string' },
        write: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    });
  } catch (error) {
    fail(`${(error as Error).message.replace(/\. To specify.*$/, '')}. Wpisz \`hg --help\`.`);
    return EXIT.usage;
  }

  const { values, positionals } = parsed;
  if (values.version) {
    info(VERSION);
    return EXIT.ok;
  }
  const [command, target] = positionals;
  // These take subcommands and paths, not a server name, as positionals.
  const withSubcommands = ['files', 'backup', 'backups', 'transfer', 'db', 'connect'].includes(
    command ?? '',
  );
  if (values.help || !command || command === 'help') {
    info(HELP);
    return command || values.help ? EXIT.ok : EXIT.usage;
  }

  const options: Options = {
    server: values.server ?? (withSubcommands ? undefined : target),
    json: values.json,
    api: values.api,
    yes: values.yes,
    follow: values.follow,
    token: values.token,
    browser: !values['no-browser'],
    dryRun: values['dry-run'],
    noRestart: values['no-restart'],
    noDelete: values['no-delete'],
    message: values.message,
    clean: values.clean,
    all: values.all,
    recursive: values.recursive,
    noBackup: values['no-backup'],
    host: values.host,
    port: values.port,
    user: values.user,
    passwordStdin: values['password-stdin'],
    dir: values.dir,
    db: values.db,
    label: values.label,
    write: values.write,
  };

  const notice = await startUpdateNotice(options, command).catch(() => async () => undefined);
  try {
    switch (command) {
      case 'login':
        await login(options);
        break;
      case 'logout':
        await logout(options);
        break;
      case 'whoami':
        await whoami(options);
        break;
      case 'servers':
      case 'ls':
        await servers(options);
        break;
      case 'status':
        await status(options);
        break;
      case 'start':
      case 'stop':
      case 'restart':
      case 'kill':
        await power(command, options);
        break;
      case 'logs':
        await logs(options);
        break;
      case 'console':
        await consoleCommand(options);
        break;
      case 'link':
        await link(options);
        break;
      case 'unlink':
        await unlink(options);
        break;
      case 'diff':
        await diff(options);
        break;
      case 'deploy':
        await deploy(options);
        break;
      case 'deploys':
        await deploys(options);
        break;
      case 'rollback':
        await rollback(options);
        break;
      case 'dev':
        await dev(options);
        break;
      case 'pull':
        await pull(options);
        break;
      case 'update':
        await update(options);
        break;
      case 'files':
        await filesCommand(positionals.slice(1), options);
        break;
      case 'backup':
      case 'backups':
        await backupCommand(positionals.slice(1), options);
        break;
      case 'db':
      case 'database':
        await dbCommand(positionals.slice(1), options);
        break;
      case 'connect':
        await connectCommand(positionals.slice(1), options);
        break;
      case 'transfer':
        await transfer(options);
        break;
      default:
        fail(`Nie znam komendy „${command}”. Wpisz \`hg --help\`.`);
        return EXIT.usage;
    }
    await notice();
    return EXIT.ok;
  } catch (error) {
    if (error instanceof CliError) {
      fail(error.message);
      return error.exitCode;
    }
    fail(`Nieoczekiwany błąd: ${(error as Error).message}`);
    return EXIT.error;
  }
}
