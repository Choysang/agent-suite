import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { paths } from '../src/runtime.mjs';
import { lintContext } from '../src/context-lint.mjs';

function makeEnv(t) {
  const temp = mkdtempSync(join(tmpdir(), 'context-lint 中文 '));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, 'repo');
  const home = join(temp, 'home');
  mkdirSync(join(root, 'guidelines/universal'), { recursive: true });
  mkdirSync(join(home, '.claude/rules/ecc'), { recursive: true });
  mkdirSync(join(home, '.claude/rules/typescript'), { recursive: true });
  mkdirSync(join(home, '.claude/rules/ecc/typescript'), { recursive: true });
  mkdirSync(join(home, '.codex/skills'), { recursive: true });
  mkdirSync(join(home, '.agents/skills'), { recursive: true });
  mkdirSync(join(home, '.claude/skills'), { recursive: true });
  return { temp, root, home, p: paths({ root, home, env: {}, configHome: join(home, '.agent-suite') }) };
}

test('lintContext catches README in rules, byte duplicates, conflicting routing, missing CLI, unconditional imports, and budget overflow', t => {
  const { p, home } = makeEnv(t);
  writeFileSync(join(home, '.claude/RTK.md'), '# RTK\n');
  writeFileSync(join(home, '.claude/CLAUDE.md'), '@RTK.md\n# Guide\n<!-- team-agent:claude-code routing:start -->\n<!-- team-agent:claude-code routing:end -->\n');
  writeFileSync(join(home, '.claude/rules/ecc/README.md'), '# Rules\n./install.sh typescript\n');
  const tsRule = '---\npaths:\n  - "**/*.ts"\n---\n# TS Style\n';
  writeFileSync(join(home, '.claude/rules/typescript/coding-style.md'), tsRule);
  writeFileSync(join(home, '.claude/rules/ecc/typescript/coding-style.md'), tsRule);
  writeFileSync(join(home, '.claude/rules/performance.md'), '# Perf\nUse Haiku 4.5 and Opus 4.5\n');
  writeFileSync(join(home, '.claude/rules/workflow.md'), '# Flow\nRun `gh search repos` first.\n' + 'x'.repeat(2000));

  const res = lintContext(p, { maxAlwaysOnBytes: 1500, checkCliAvailable: () => false });
  assert.equal(res.ok, false);
  const rules = new Set(res.findings.map(f => f.rule));
  assert.ok(rules.has('rules-no-unconditional-imports'));
  assert.ok(rules.has('rules-no-readme'));
  assert.ok(rules.has('rules-no-byte-duplicates'));
  assert.ok(rules.has('rules-no-conflicting-routing'));
  assert.ok(rules.has('rules-no-missing-cli-mandates'));
  assert.ok(rules.has('always-on-byte-budget'));
});

test('lintContext flags diverged skill copies but passes linked junctions to one canonical source', t => {
  const { p, home } = makeEnv(t);
  writeFileSync(join(home, '.claude/CLAUDE.md'), '# Minimal\n');
  mkdirSync(join(home, '.agents/skills/demo-skill'), { recursive: true });
  writeFileSync(join(home, '.agents/skills/demo-skill/SKILL.md'), '# Demo v2\n');
  mkdirSync(join(home, '.claude/skills/demo-skill'), { recursive: true });
  writeFileSync(join(home, '.claude/skills/demo-skill/SKILL.md'), '# Demo v1\n');

  const bad = lintContext(p, { checkCliAvailable: () => true });
  assert.equal(bad.ok, false);
  assert.ok(bad.findings.some(f => f.rule === 'skills-no-diverged-copies'));

  // Replace duplicate with link/junction to canonical source -> should pass cleanly
  rmSync(join(home, '.claude/skills/demo-skill'), { recursive: true, force: true });
  symlinkSync(join(home, '.agents/skills/demo-skill'), join(home, '.claude/skills/demo-skill'), process.platform === 'win32' ? 'junction' : 'dir');
  const good = lintContext(p, { checkCliAvailable: () => true });
  assert.equal(good.ok, true);
  assert.equal(good.summary.errors, 0);
  assert.equal(good.summary.warnings, 0);
});
