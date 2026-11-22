import { run } from './main.js';
import { cleanupOldBinary } from './update.js';

void cleanupOldBinary();
void run(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
