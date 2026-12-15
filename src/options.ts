export interface Options {
  server?: string;
  json: boolean;
  api?: string;
  yes: boolean;
  follow: boolean;
  token?: string;
  /** `--no-browser` turns this off. */
  browser: boolean;
  dryRun: boolean;
  noRestart: boolean;
  noDelete: boolean;
  message?: string;
  /** `hg deploy --clean`. */
  clean: boolean;
  /** `hg pull --all`: also bot data, logs and ignored files. */
  all: boolean;
  /** `hg files rm -r`. */
  recursive: boolean;
  /** `hg backup restore --no-backup`: skip the safety backup. */
  noBackup: boolean;
  /** `hg transfer`: the old host. */
  host?: string;
  port?: string;
  user?: string;
  passwordStdin?: boolean;
  dir?: string;
  /** `hg db`: which database (name or id). */
  db?: string;
  /** `hg db share`, `hg connect add`: the name the other server sees. */
  label?: string;
  /** `hg db query/shell --write`: allow changing data. */
  write: boolean;
}
