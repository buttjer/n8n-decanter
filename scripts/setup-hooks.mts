import { execFileSync } from 'node:child_process';

const DESIRED = 'scripts/hooks';

function git(args: string[], quiet = false): string {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: quiet ? ['ignore', 'pipe', 'ignore'] : 'pipe',
  }).trim();
}

try {
  if (git(['rev-parse', '--is-inside-work-tree'], true) !== 'true') process.exit(0);
} catch {
  process.exit(0);
}

let current = '';
try {
  current = git(['config', '--get', 'core.hooksPath']);
} catch {
}

if (current === DESIRED) process.exit(0);

git(['config', 'core.hooksPath', DESIRED]);
// stderr, not stdout: `prepare` also runs under `npm pack`, and npm forwards a
// lifecycle script's stdout into its own — which corrupts `npm pack --json`.
console.error(`[setup-hooks] core.hooksPath -> ${DESIRED} (main-commit guard active)`);
