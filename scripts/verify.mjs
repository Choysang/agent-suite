import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { SOURCE_ROOT } from '../src/runtime.mjs';

// Guard: run Node unit tests under a fresh sentinel home so any un-isolated CLI test
// (e.g. forgetting USERPROFILE/HOME/CODEX_HOME on Windows) fails verification deterministically.
const sentinelHome = mkdtempSync(join(tmpdir(), 'agent-suite-home-guard-'));
try {
  console.log(`\n> ${process.execPath} --test test/*.test.mjs (with home-isolation sentinel)`);
  const testEnv = {
    ...process.env,
    HOME: sentinelHome,
    USERPROFILE: sentinelHome,
    AGENT_SUITE_HOME: join(sentinelHome, '.agent-suite'),
    CODEX_HOME: join(sentinelHome, '.codex'),
    CLAUDE_CONFIG_DIR: join(sentinelHome, '.claude'),
    WORKBUDDY_CONFIG_DIR: join(sentinelHome, '.workbuddy-ai'),
    CODEBUDDY_CONFIG_DIR: join(sentinelHome, '.codebuddy'),
  };
  const nodeTests = spawnSync(process.execPath, ['--test', 'test/*.test.mjs'], {
    cwd: SOURCE_ROOT, env: testEnv, stdio: 'inherit', windowsHide: true,
  });
  if (nodeTests.error) throw nodeTests.error;
  if (nodeTests.status !== 0) process.exit(nodeTests.status ?? 1);
  const leaked = readdirSync(sentinelHome);
  if (leaked.length > 0) {
    throw new Error(`Test suite mutated host home directory without isolation (leaked entries: ${leaked.join(', ')})`);
  }
} finally {
  rmSync(sentinelHome, { recursive: true, force: true });
}

const checks = [
  [process.env.AGENT_SUITE_PYTHON || 'python', ['-m', 'pytest', 'knowledge/.agents/skills/kb/scripts', '-q'], SOURCE_ROOT],
  [process.env.AGENT_SUITE_PYTHON || 'python', ['knowledge/.agents/skills/kb/scripts/kb.py', '--vault', 'knowledge', 'lint', 'Templates'], SOURCE_ROOT],
  [process.execPath, ['--test', 'test/*.test.ts'], join(SOURCE_ROOT, 'handoff')],
  [process.execPath, ['node_modules/typescript/bin/tsc'], join(SOURCE_ROOT, 'handoff')],
];
for (const [command, args, cwd] of checks) {
  console.log(`\n> ${command} ${args.join(' ')}`);
  const child = spawnSync(command, args, { cwd, stdio: 'inherit', windowsHide: true });
  if (child.error) throw child.error;
  if (child.status !== 0) process.exit(child.status ?? 1);
}
for (const directory of ['guidelines/codex', 'guidelines/claude', 'guidelines/universal']) {
  for (const file of readdirSync(join(SOURCE_ROOT, directory))) {
    const text = readFileSync(join(SOURCE_ROOT, directory, file), 'utf8');
    if (/D:[/\\]zuomian|C:[/\\]Users[/\\]华为/.test(text)) throw new Error(`Machine-specific path in ${directory}/${file}`);
  }
}
console.log('\nAll verification checks passed.');
