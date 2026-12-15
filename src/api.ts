import { apiUrl, readCredentials } from './config.js';
import { olderThan, VERSION } from './version.js';

/** Process exit codes (listed in the README). */
export const EXIT = { ok: 0, error: 1, usage: 2, auth: 3, forbidden: 4, conflict: 5 } as const;

export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode: number = EXIT.error,
    readonly code?: string,
  ) {
    super(message);
  }
}

export const USER_AGENT = `hypergrid-cli/${VERSION} (${process.platform}-${process.arch})`;

interface RequestOptions {
  method?: string;
  body?: unknown;
  /** Send without a token (login). */
  anonymous?: boolean;
  base?: string;
  /** Use this token instead of the stored one (right after login). */
  token?: string;
  /** Streamed upload instead of a JSON body. */
  stream?: { body: NodeJS.ReadableStream | AsyncIterable<Uint8Array>; contentType: string };
  timeoutMs?: number;
}

/** API (and Wings) messages a customer may see, in Polish. */
const KNOWN_MESSAGES: [RegExp, string][] = [
  [
    /deployment from (.+) is in progress|another deployment is running/i,
    'Na tym serwerze trwa już inne wdrożenie. Poczekaj chwilę i spróbuj ponownie.',
  ],
  [/no deployment to roll back/i, 'Nie ma wdrożenia do cofnięcia.'],
  [
    /can no longer be rolled back/i,
    'Tego wdrożenia nie da się już cofnąć (serwer trzyma 5 ostatnich migawek).',
  ],
  [
    /checksum mismatch|different size than planned|missing from the archive|archive is damaged/i,
    'Plik zmienił się w trakcie wysyłania albo przesył się uszkodził. Na serwerze nic się nie zmieniło; spróbuj jeszcze raz.',
  ],
  [
    /larger than the disk|larger than the plan|disk space/i,
    'Pliki nie mieszczą się na dysku pakietu.',
  ],
  [/already applied/i, 'To wdrożenie zostało już wysłane.'],
  [
    /does not exist on the server/i,
    'Plik zniknął z serwera w trakcie pobierania. Spróbuj ponownie.',
  ],
  [/Too much for one push/i, 'Za dużo zmian naraz dla hg dev. Wyślij je komendą hg deploy.'],
  [/Wrong login or password for the old host/i, 'Zły login albo hasło do starego hostingu.'],
  [
    /Could not connect to the old host/i,
    'Nie mogę połączyć się ze starym hostingiem. Sprawdź adres i port.',
  ],
  [/old host did not answer in time/i, 'Stary hosting nie odpowiedział na czas.'],
  [/does not offer SFTP/i, 'Stary hosting nie udostępnia SFTP (potrzebny jest dostęp SFTP).'],
  [/old host returned an error/i, 'Stary hosting zgłosił błąd przy czytaniu plików.'],
  [/folder does not exist on the old host/i, 'Na starym hostingu nie ma takiego folderu.'],
  [
    /too large for this transfer|do not fit on this server/i,
    'Pliki nie mieszczą się na dysku pakietu.',
  ],
  [/too many files for this transfer/i, 'Za dużo plików do przeniesienia naraz.'],
  [/Could not write files to this server/i, 'Nie udało się zapisać plików na serwerze.'],
  [/transfer was (cancelled|interrupted)/i, 'Transfer został przerwany.'],
  [
    /Too many failed logins to the old host/i,
    'Za dużo nieudanych logowań do starego hostingu. Spróbuj za godzinę.',
  ],
  [/host name could not be found/i, 'Nie znam takiego adresu (sprawdź nazwę hosta).'],
  [/address is not allowed|port is not allowed/i, 'Ten adres albo port jest niedozwolony.'],
  [
    /transfer to this server is already running|already have a transfer running/i,
    'Trwa już inny transfer. Poczekaj, aż się skończy.',
  ],
  [/This plan does not include databases/i, 'Ten pakiet nie ma baz danych.'],
  [/Database limit reached/i, 'Osiągnięto limit baz w pakiecie.'],
  [
    /Database name: a-z|Link name: a-z/i,
    'Nazwa: małe litery a-z, cyfry i _, zaczyna się literą, do 24 znaków.',
  ],
  [
    /already has a database with (that|this) name/i,
    'Serwer ma już bazę o tej nazwie; wybierz inną (--label).',
  ],
  [
    /Databases are not available on this node/i,
    'Bazy danych nie są jeszcze dostępne w tej lokalizacji.',
  ],
  [/database server is full/i, 'Serwer baz danych jest pełny. Napisz do nas na Discordzie.'],
  [/already shared with that server/i, 'Ta baza jest już udostępniona temu serwerowi.'],
  [/can be shared with up to/i, 'Osiągnięto limit serwerów, którym można udostępnić tę bazę.'],
  [/This is the server the database lives on/i, 'To serwer, na którym jest baza.'],
  [/another location|same location/i, 'Oba serwery muszą być w tej samej lokalizacji.'],
  [/cannot be linked to itself/i, 'Serwer nie może połączyć się sam ze sobą.'],
  [/This link already exists/i, 'To połączenie już istnieje.'],
  [
    /already has a link with that name/i,
    'Serwer ma już połączenie o tej nazwie; podaj inną (--label).',
  ],
  [/can have up to \d+ links/i, 'Osiągnięto limit połączeń tego serwera.'],
  [/took longer than 10 seconds/i, 'Zapytanie trwało dłużej niż 10 sekund.'],
  [/Read-only mode/i, 'To zapytanie zmienia dane. Dodaj --write, jeśli na pewno tego chcesz.'],
  [
    /Transaction commands/i,
    'BEGIN, COMMIT, ROLLBACK i SET TRANSACTION nie działają w tej konsoli.',
  ],
  [/database\.write/i, 'Nie masz uprawnienia do zmiany danych w tej bazie.'],
  [/backup is locked/i, 'Ta kopia jest zablokowana; odblokuj ją w panelu.'],
  [
    /is a folder on the server/i,
    'Na serwerze w miejscu pliku jest folder o tej samej nazwie. Zmień nazwę jednego z nich.',
  ],
];

/** The Polish version of a known API message, or the message itself. */
export function polish(message: string): string {
  return KNOWN_MESSAGES.find(([pattern]) => pattern.test(message))?.[1] ?? message;
}

/** Turns API errors into Polish messages with the right exit code. */
function errorFor(status: number, code: string | undefined, message: string | undefined) {
  if (status === 401) {
    return new CliError(
      message?.includes('expired') || message?.includes('revoked')
        ? 'Logowanie wygasło albo zostało odwołane. Wpisz `hg login`.'
        : 'Nie jesteś zalogowany. Wpisz `hg login`.',
      EXIT.auth,
      code,
    );
  }
  if (status === 403) {
    return new CliError(
      message?.includes('Personal tokens')
        ? 'Tego nie da się zrobić z terminala. Użyj panelu.'
        : 'Brak uprawnień do tej operacji na tym serwerze.',
      EXIT.forbidden,
      code,
    );
  }
  if (status === 404) return new CliError('Nie znaleziono serwera.', EXIT.error, code);
  const known = message ? KNOWN_MESSAGES.find(([pattern]) => pattern.test(message)) : undefined;
  if (known) return new CliError(known[1], status === 409 ? EXIT.conflict : EXIT.error, code);
  if (status === 409) return new CliError(message ?? 'Konflikt stanu.', EXIT.conflict, code);
  if (status === 429)
    return new CliError('Za dużo żądań. Odczekaj chwilę i spróbuj ponownie.', EXIT.error, code);
  if (status >= 500)
    return new CliError(
      'Serwer HyperGrid chwilowo nie odpowiada. Spróbuj za chwilę.',
      EXIT.error,
      code,
    );
  return new CliError(message ?? `Błąd ${status}`, EXIT.error, code);
}

/** Sends the request and checks the status; the caller reads the body (JSON or a stream). */
export async function requestRaw(path: string, options: RequestOptions = {}): Promise<Response> {
  const credentials = options.anonymous
    ? null
    : options.token
      ? { token: options.token, apiUrl: options.base ?? (await apiUrl()) }
      : await readCredentials();
  if (!options.anonymous && !credentials) {
    throw new CliError('Nie jesteś zalogowany. Wpisz `hg login`.', EXIT.auth);
  }
  const base = options.base ?? credentials?.apiUrl ?? (await apiUrl());

  let response: Response;
  try {
    response = await fetch(`${base}/v1/${path}`, {
      method: options.method ?? (options.body === undefined && !options.stream ? 'GET' : 'POST'),
      headers: {
        'user-agent': USER_AGENT,
        accept: 'application/json',
        ...(options.stream
          ? { 'content-type': options.stream.contentType }
          : options.body === undefined
            ? {}
            : { 'content-type': 'application/json' }),
        ...(credentials ? { authorization: `Bearer ${credentials.token}` } : {}),
      },
      body: options.stream
        ? (options.stream.body as unknown as ReadableStream)
        : options.body === undefined
          ? undefined
          : JSON.stringify(options.body),
      ...(options.stream ? { duplex: 'half' } : {}),
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    } as RequestInit);
  } catch {
    throw new CliError(
      `Brak połączenia z ${new URL(base).host}. Sprawdź internet albo adres API (--api).`,
    );
  }

  const minimum = response.headers.get('x-hg-min-cli');
  if (minimum && olderThan(VERSION, minimum)) {
    throw new CliError(
      `Ta wersja CLI (${VERSION}) jest za stara; wymagana co najmniej ${minimum}. Zaktualizuj CLI.`,
      EXIT.error,
      'outdated',
    );
  }

  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as {
      error?: { code?: string; message?: string };
    } | null;
    throw errorFor(response.status, payload?.error?.code, payload?.error?.message);
  }
  return response;
}

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const response = await requestRaw(path, options);
  if (response.status === 204) return undefined as T;
  return (await response.json().catch(() => null)) as T;
}

export interface Server {
  id: string;
  identifier: string;
  name: string;
  description: string;
  state: 'installing' | 'installed' | 'suspended' | 'deleting' | 'failed';
  memory: number;
  disk: number;
  cpuLimit: number;
  ownerId: string;
}

export async function listServers(): Promise<Server[]> {
  const servers: Server[] = [];
  let cursor: string | null = null;
  do {
    const query: string = cursor ? `?limit=100&cursor=${encodeURIComponent(cursor)}` : '?limit=100';
    const page: { servers: Server[]; nextCursor: string | null } = await request(`servers${query}`);
    servers.push(...page.servers);
    cursor = page.nextCursor;
  } while (cursor);
  return servers;
}
