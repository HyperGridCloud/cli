import { createInterface } from 'node:readline/promises';
import { stdin, stdout, stderr } from 'node:process';

/** Colours only on a terminal, and never when NO_COLOR is set. */
const colour = stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: string) => (text: string) =>
  colour ? `\u001b[${code}m${text}\u001b[0m` : text;

export const c = {
  bold: paint('1'),
  dim: paint('2'),
  red: paint('31'),
  green: paint('32'),
  yellow: paint('33'),
  blue: paint('34'),
  cyan: paint('36'),
};

export const ok = (text: string) => stdout.write(`${c.green('✔')} ${text}\n`);
export const info = (text: string) => stdout.write(`${text}\n`);
export const warn = (text: string) => stderr.write(`${c.yellow('!')} ${text}\n`);
export const fail = (text: string) => stderr.write(`${c.red('✖')} ${text}\n`);

export function json(value: unknown) {
  stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

/** Pads columns by their visible width; good enough for names and states. */
export function table(head: string[], rows: string[][]) {
  // eslint-disable-next-line no-control-regex
  const visible = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '').length;
  const widths = head.map((title, index) =>
    Math.max(visible(title), ...rows.map((row) => visible(row[index] ?? ''))),
  );
  const line = (cells: string[]) =>
    cells
      .map((cell, index) =>
        index === cells.length - 1 ? cell : cell + ' '.repeat(widths[index]! - visible(cell)),
      )
      .join('  ');
  info(c.dim(line(head)));
  for (const row of rows) info(line(row));
}

/** Label and value pairs, labels padded to one width (credentials). */
export function fields(rows: [string, string][]) {
  const width = Math.max(...rows.map(([label]) => label.length));
  for (const [label, value] of rows) info(`${c.dim(label.padEnd(width))}  ${value}`);
}

export function bytes(value: number) {
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(size < 10 ? 1 : 0).replace('.', ',')} ${units[unit]}`;
}

export function duration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days) return `${days} d ${hours} h`;
  if (hours) return `${hours} h ${minutes} min`;
  if (minutes) return `${minutes} min`;
  return `${seconds} s`;
}

export const interactive = () => Boolean(stdin.isTTY && stdout.isTTY);

/** Numbered choice; returns the index. Only call when `interactive()`. */
export async function choose(question: string, options: string[]): Promise<number> {
  info(c.bold(question));
  options.forEach((option, index) => info(`  ${c.cyan(String(index + 1))}. ${option}`));
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    for (;;) {
      const answer = (await rl.question(`Wybierz 1–${options.length}: `)).trim();
      const picked = Number(answer);
      if (Number.isInteger(picked) && picked >= 1 && picked <= options.length) return picked - 1;
    }
  } finally {
    rl.close();
  }
}

export async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = (await rl.question(`${question} [t/N] `)).trim().toLowerCase();
    return ['t', 'tak', 'y', 'yes'].includes(answer);
  } finally {
    rl.close();
  }
}

/** A one-line spinner on stderr; a no-op off a terminal. */
export function spinner(text: string) {
  if (!stderr.isTTY) {
    return { update: (_: string) => undefined, stop: () => undefined };
  }
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let frame = 0;
  let label = text;
  const timer = setInterval(() => {
    stderr.write(`\r${c.cyan(frames[frame++ % frames.length]!)} ${label}\u001b[K`);
  }, 90);
  return {
    update: (next: string) => {
      label = next;
    },
    stop: () => {
      clearInterval(timer);
      stderr.write('\r\u001b[K');
    },
  };
}

/** Polish plural: 1 plik, 2–4 pliki, 5+ plików (12–14 plików). */
export function plural(count: number, one: string, few: string, many: string): string {
  const tens = count % 100;
  const ones = count % 10;
  if (count === 1) return `1 ${one}`;
  if (ones >= 2 && ones <= 4 && (tens < 12 || tens > 14)) return `${count} ${few}`;
  return `${count} ${many}`;
}

export const files = (count: number) => plural(count, 'plik', 'pliki', 'plików');

/** Asks for the exact name of the thing about to be changed (server, backup). */
export async function typedName(name: string): Promise<boolean> {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = await rl.question(`Wpisz nazwę serwera (${name}), żeby potwierdzić: `);
    return answer.trim() === name;
  } finally {
    rl.close();
  }
}

/** A question whose answer is not shown (passwords). Only call when `interactive()`. */
export async function secret(question: string): Promise<string> {
  const rl = createInterface({ input: stdin, output: stdout, terminal: true });
  const writer = rl as unknown as { _writeToOutput: (text: string) => void };
  let asked = false;
  writer._writeToOutput = (text: string) => {
    // Print the question once; swallow the echo of what is typed.
    if (!asked) {
      stdout.write(text);
      asked = true;
    }
  };
  try {
    const answer = await rl.question(question);
    stdout.write('\n');
    return answer;
  } finally {
    rl.close();
  }
}
