import { readConfig, writeConfig } from './config.js';
import { CliError, request, USER_AGENT } from './api.js';

/**
 * The live console on Wings, the same socket the panel uses: a short-lived
 * token from the API, sent as the `auth` event, renewed on `token expiring`.
 * Wings only accepts the panel's Origin, so the CLI sends it.
 */

export type PowerState = 'offline' | 'starting' | 'running' | 'stopping';

export interface Stats {
  memory: number;
  memoryLimit: number;
  cpu: number;
  disk: number;
  uptime: number;
  state?: PowerState;
}

export interface ConsoleHandlers {
  onReady?: () => void;
  onOutput?: (line: string) => void;
  onStatus?: (state: PowerState) => void;
  onStats?: (stats: Stats) => void;
  onSystem?: (text: string) => void;
  onError?: (text: string) => void;
  onClose?: () => void;
}

export interface ConsoleConnection {
  send(event: string, args?: string[]): void;
  close(): void;
}

async function panelOrigin(): Promise<string> {
  const config = await readConfig();
  if (config.panelUrl) return new URL(config.panelUrl).origin;
  const { panelUrl } = await request<{ panelUrl: string }>('cli/whoami');
  await writeConfig({ ...config, panelUrl });
  return new URL(panelUrl).origin;
}

export async function openConsole(
  identifier: string,
  handlers: ConsoleHandlers,
): Promise<ConsoleConnection> {
  const issue = () =>
    request<{ token: string; socket: string }>(`servers/${identifier}/websocket`, {
      method: 'POST',
      body: {},
    });
  const [credentials, origin] = await Promise.all([issue(), panelOrigin()]);

  const socket = new WebSocket(credentials.socket, {
    headers: { origin, 'user-agent': USER_AGENT },
  } as unknown as string[]);

  const send = (event: string, args: string[] = []) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ event, args }));
  };

  let opened = false;
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => {
      opened = true;
      send('auth', [credentials.token]);
      resolve();
    });
    socket.addEventListener('error', () => {
      if (!opened) {
        reject(
          new CliError(
            'Nie można połączyć się z konsolą serwera. Serwer bota może być chwilowo niedostępny.',
          ),
        );
      }
    });
  });

  socket.addEventListener('message', (message) => {
    let payload: { event: string; args?: string[] };
    try {
      payload = JSON.parse(String(message.data)) as { event: string; args?: string[] };
    } catch {
      return;
    }
    const arg = payload.args?.[0] ?? '';
    switch (payload.event) {
      case 'auth success':
        handlers.onReady?.();
        break;
      case 'console output':
      case 'install output':
        for (const line of arg.split(/\r?\n/)) if (line.length) handlers.onOutput?.(line);
        break;
      case 'daemon message':
        handlers.onSystem?.(arg);
        break;
      case 'daemon error':
      case 'jwt error':
        handlers.onError?.(arg);
        break;
      case 'status':
        handlers.onStatus?.(arg as PowerState);
        break;
      case 'stats':
        try {
          const raw = JSON.parse(arg) as {
            memory_bytes: number;
            memory_limit_bytes: number;
            cpu_absolute: number;
            disk_bytes: number;
            uptime: number;
            state?: PowerState;
          };
          handlers.onStats?.({
            memory: raw.memory_bytes,
            memoryLimit: raw.memory_limit_bytes,
            cpu: raw.cpu_absolute,
            disk: raw.disk_bytes,
            uptime: raw.uptime,
            state: raw.state,
          });
        } catch {
          /* The next frame follows in a second. */
        }
        break;
      case 'token expiring':
        void issue()
          .then((fresh) => send('auth', [fresh.token]))
          .catch(() => undefined);
        break;
      case 'token expired':
        socket.close();
        break;
    }
  });
  socket.addEventListener('close', () => handlers.onClose?.());

  return { send, close: () => socket.close() };
}
