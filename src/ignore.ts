/**
 * A small `.gitignore` matcher: comments, `!` negation, `/` anchoring,
 * trailing `/` for folders, `*`, `?`, `**` and `[abc]`. The last matching
 * rule wins, as in Git.
 */

interface Rule {
  regex: RegExp;
  negate: boolean;
  dirOnly: boolean;
}

function globToRegex(glob: string): string {
  let out = '';
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]!;
    if (char === '*') {
      if (glob[index + 1] === '*') {
        // `**/` matches any number of folders, a trailing `**` everything.
        if (glob[index + 2] === '/') {
          out += '(?:.*/)?';
          index += 2;
        } else {
          out += '.*';
          index += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (char === '?') {
      out += '[^/]';
    } else if (char === '[') {
      const end = glob.indexOf(']', index + 1);
      if (end === -1) {
        out += '\\[';
      } else {
        out += `[${glob.slice(index + 1, end).replace(/\\/g, '\\\\')}]`;
        index = end;
      }
    } else {
      out += char.replace(/[.+^${}()|\\]/g, '\\$&');
    }
  }
  return out;
}

export function compileRules(lines: string[]): Rule[] {
  const rules: Rule[] = [];
  for (const raw of lines) {
    let line = raw.replace(/\r$/, '');
    if (!line.trim() || line.startsWith('#')) continue;
    line = line.replace(/(?<!\\)\s+$/, '');
    let negate = false;
    if (line.startsWith('!')) {
      negate = true;
      line = line.slice(1);
    }
    let dirOnly = false;
    if (line.endsWith('/')) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    // A pattern with a slash (other than at the end) is relative to the root.
    const anchored = line.startsWith('/') || line.includes('/');
    line = line.replace(/^\//, '');
    if (!line) continue;
    const body = globToRegex(line);
    const regex = new RegExp(anchored ? `^${body}(?:/.*)?$` : `(?:^|/)${body}(?:/.*)?$`);
    rules.push({ regex, negate, dirOnly });
  }
  return rules;
}

export class Matcher {
  private readonly rules: Rule[];

  constructor(lines: string[]) {
    this.rules = compileRules(lines);
  }

  /** `path` uses `/` and is relative to the project root. */
  matches(path: string, isDir = false): boolean {
    let ignored = false;
    for (const rule of this.rules) {
      if (rule.dirOnly && !isDir) {
        // `logs/` also covers files inside a `logs` folder.
        const inside = path.split('/').slice(0, -1);
        let hit = false;
        for (let depth = 1; depth <= inside.length; depth += 1) {
          if (rule.regex.test(inside.slice(0, depth).join('/'))) hit = true;
        }
        if (!hit) continue;
        ignored = !rule.negate;
        continue;
      }
      if (rule.regex.test(path)) ignored = !rule.negate;
    }
    return ignored;
  }
}
