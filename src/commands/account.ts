import { spawn } from 'node:child_process';
import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { CliError, EXIT, request } from '../api.js';
import {
  apiUrl,
  clearCredentials,
  maskToken,
  readConfig,
  readCredentials,
  writeConfig,
  writeCredentials,
} from '../config.js';
import { c, info, interactive, json, ok, spinner, warn } from '../ui.js';
import type { Options } from '../options.js';

interface WhoAmI {
  user: { id: string; displayName: string; email: string };
  token: {
    id: string;
    name: string;
    prefix: string;
    expiresAt: string | null;
    stopsWorkingAt: string;
  } | null;
  minCliVersion: string;
  panelUrl: string;
}

export function maskEmail(email: string): string {
  const [name, domain] = email.split('@');
  if (!name || !domain) return email;
  return `${name[0]}***@${domain}`;
}

export function platformName(): string {
  const os = process.platform === 'win32' ? 'windows' : process.platform;
  return `${os}-${process.arch}`;
}

/** The API accepts letters, digits and simple punctuation, up to 64 characters. */
export function deviceName(raw = hostname()): string {
  const clean = raw
    .replace(/[^\p{L}\p{N} ._\-()']/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64);
  return clean || 'Komputer';
}

function openBrowser(url: string) {
  const [command, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '""', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}

async function saveLogin(token: string, base: string, whoami: WhoAmI) {
  await writeCredentials({
    token,
    tokenId: whoami.token?.id,
    apiUrl: base,
    user: whoami.user,
  });
  await writeConfig({ ...(await readConfig()), apiUrl: base, panelUrl: whoami.panelUrl });
}

export async function login(options: Options) {
  const base = await apiUrl(options.api);

  if (options.token) {
    if (!options.token.startsWith('hgp_')) {
      throw new CliError('Token powinien zaczynać się od hgp_.', EXIT.usage);
    }
    const whoami = await request<WhoAmI>('cli/whoami', { base, token: options.token });
    await saveLogin(options.token, base, whoami);
    if (options.json) return json({ user: whoami.user });
    ok(`Zalogowano jako ${c.bold(whoami.user.displayName)} (${maskEmail(whoami.user.email)})`);
    return;
  }

  const device = await request<{
    deviceCode: string;
    userCode: string;
    verificationUri: string;
    verificationUriComplete: string;
    expiresIn: number;
    interval: number;
  }>('cli/device', {
    anonymous: true,
    base,
    body: { deviceName: deviceName(), platform: platformName() },
  });

  // The page opens with the code filled in: one click on "Zezwól". The code is
  // shown so the person can check that the page asks about this terminal.
  const opened = options.browser && interactive() && openBrowser(device.verificationUriComplete);
  if (opened) {
    info('Otworzyłem przeglądarkę. Kliknij „Zezwól”, jeśli widzisz ten sam kod:');
    info(`  ${c.bold(device.userCode)}`);
    info(c.dim(`Nie otworzyła się? Wejdź na ${device.verificationUriComplete}`));
  } else {
    info(`Otwórz w przeglądarce: ${c.cyan(device.verificationUriComplete)}`);
    info(`i kliknij „Zezwól”, jeśli widzisz kod ${c.bold(device.userCode)}.`);
  }

  const spin = spinner('Czekam na zgodę w przeglądarce…');
  const deadline = Date.now() + device.expiresIn * 1000;
  let interval = device.interval;
  try {
    while (Date.now() < deadline) {
      await sleep(interval * 1000);
      try {
        const minted = await request<{
          token: string;
          tokenId: string;
          expiresAt: string | null;
          user: WhoAmI['user'];
        }>('cli/token', { anonymous: true, base, body: { deviceCode: device.deviceCode } });
        spin.stop();
        const whoami = await request<WhoAmI>('cli/whoami', { base, token: minted.token });
        await saveLogin(minted.token, base, whoami);
        if (options.json) return json({ user: minted.user, expiresAt: minted.expiresAt });
        ok(`Zalogowano jako ${c.bold(minted.user.displayName)} (${maskEmail(minted.user.email)})`);
        info(
          c.dim(
            minted.expiresAt
              ? `Token ważny do ${new Date(minted.expiresAt).toLocaleDateString('pl-PL')}.`
              : 'Token bez limitu: odwołasz go w panelu (CLI → Urządzenia) albo `hg logout`.',
          ),
        );
        return;
      } catch (error) {
        if (!(error instanceof CliError)) throw error;
        if (error.code === 'authorization_pending') continue;
        if (error.code === 'slow_down') {
          interval += 5;
          continue;
        }
        if (error.code === 'access_denied') {
          throw new CliError('Logowanie odrzucone w panelu.', EXIT.auth);
        }
        if (error.code === 'expired_token') {
          throw new CliError('Kod wygasł. Wpisz `hg login` jeszcze raz.', EXIT.auth);
        }
        throw error;
      }
    }
    throw new CliError('Kod wygasł. Wpisz `hg login` jeszcze raz.', EXIT.auth);
  } finally {
    spin.stop();
  }
}

export async function logout(options: Options) {
  const credentials = await readCredentials();
  if (!credentials) {
    if (options.json) return json({ loggedOut: false });
    info('Nie byłeś zalogowany.');
    return;
  }
  if (process.env.HG_TOKEN) {
    throw new CliError('Token pochodzi ze zmiennej HG_TOKEN; usuń ją ze środowiska.', EXIT.usage);
  }
  try {
    await request('cli/logout', { method: 'POST', body: {} });
  } catch (error) {
    // A token that no longer works is as good as logged out; drop it anyway.
    if (!(error instanceof CliError) || error.exitCode !== EXIT.auth) {
      warn('Nie udało się odwołać tokenu na serwerze; usuwam go z tego komputera.');
    }
  }
  await clearCredentials();
  if (options.json) return json({ loggedOut: true });
  ok('Wylogowano. Token został odwołany.');
}

export async function whoami(options: Options) {
  const credentials = await readCredentials();
  if (!credentials) throw new CliError('Nie jesteś zalogowany. Wpisz `hg login`.', EXIT.auth);
  const me = await request<WhoAmI>('cli/whoami');
  if (options.json) return json(me);
  info(`${c.bold(me.user.displayName)} (${maskEmail(me.user.email)})`);
  if (me.token) {
    info(c.dim(`Urządzenie: ${me.token.name} · token ${maskToken(credentials.token)}`));
    info(
      c.dim(
        me.token.expiresAt
          ? `Ważny do ${new Date(me.token.expiresAt).toLocaleDateString('pl-PL')}`
          : `Bez limitu (wygaśnie ${new Date(me.token.stopsWorkingAt).toLocaleDateString('pl-PL')}, jeśli nieużywany)`,
      ),
    );
  }
  info(c.dim(`API: ${credentials.apiUrl}`));
}
