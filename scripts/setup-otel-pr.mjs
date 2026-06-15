import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const vendorDir = join(root, 'vendor');
const otelDir = join(vendorDir, 'opentelemetry-js');
const repo = 'https://github.com/dynatrace-oss-contrib/opentelemetry-js.git';
const branch = 'feat/context-attach-detach-tracing-channel';

function run(command, args, cwd = root) {
  console.log(`$ ${command} ${args.join(' ')}`);
  execFileSync(command, args, {
    cwd,
    stdio: 'inherit',
  });
}

await mkdir(vendorDir, { recursive: true });

if (!existsSync(otelDir)) {
  run('git', ['clone', '--depth', '1', '--branch', branch, repo, otelDir]);
} else {
  run('git', ['fetch', 'origin', branch, '--depth', '1'], otelDir);
  run('git', ['checkout', 'FETCH_HEAD'], otelDir);
}

run('npm', ['ci'], otelDir);
run('npm', ['--prefix', 'api', 'run', 'version'], otelDir);
run('npm', ['--prefix', 'api', 'run', 'compile'], otelDir);
run(
  'npm',
  ['--prefix', 'packages/opentelemetry-context-async-hooks', 'run', 'compile'],
  otelDir,
);
