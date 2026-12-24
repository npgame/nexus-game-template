import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Node 18 compatible: does not rely on import.meta.dirname.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = mkdtempSync(join(tmpdir(), 'nexus-worker-test-'));
const bin = (name) => join(root, 'node_modules', '.bin', process.platform === 'win32' ? `${name}.cmd` : name);

try {
  const build = spawnSync(
    bin('tsup'),
    [
      'worker/tests/perspective-batch.test.ts',
      '--no-config',
      '--format', 'esm',
      '--platform', 'node',
      '--out-dir', outDir,
      '--no-splitting',
    ],
    { cwd: root, stdio: 'inherit' },
  );
  if (build.status !== 0) process.exit(build.status ?? 1);

  // tsup rewrites node builtins to bare specifiers ("test", "assert/strict")
  // when bundling; restore the node: prefixes before running.
  const bundle = join(outDir, 'perspective-batch.test.mjs');
  const source = readFileSync(join(outDir, 'perspective-batch.test.js'), 'utf8')
    .replace(/from "test"/g, 'from "node:test"')
    .replace(/from "assert\/strict"/g, 'from "node:assert/strict"');
  writeFileSync(bundle, source);
  writeFileSync(join(outDir, 'package.json'), '{"type":"module"}\n');
  symlinkSync(join(root, 'node_modules'), join(outDir, 'node_modules'), 'junction');

  const run = spawnSync(process.execPath, ['--test', bundle], {
    cwd: root,
    stdio: 'inherit',
  });
  process.exitCode = run.status ?? 1;
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
