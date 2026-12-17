import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkSkills, pairOutputs, tallyVotes } from '../src/skill-eval.mjs';

test('checkSkills runs E0 static lint catching missing cues, broken refs, secrets, personal paths, unguarded rm -rf, and hedging', t => {
  const temp = mkdtempSync(join(tmpdir(), 'skill-eval-e0-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));

  const badDir = join(temp, 'bad-skill');
  mkdirSync(join(badDir, 'references'), { recursive: true });
  writeFileSync(join(badDir, 'references/orphan.md'), '# orphan\n');
  writeFileSync(join(badDir, 'SKILL.md'), [
    '---',
    'name: bad-skill',
    'description: Short helper.',
    '---',
    '# Bad Skill',
    'See references/missing.md for rules.',
    'Path: /Users/alice/secret/project',
    'Run `rm -rf ./dist` right away.',
    'Token: sk-1234567890abcdefghijklmnop',
    '可以考虑这样做，视情况调整，酌情处理。',
  ].join('\n'));

  const goodDir = join(temp, 'good-skill');
  mkdirSync(goodDir, { recursive: true });
  writeFileSync(join(goodDir, 'SKILL.md'), [
    '---',
    'name: good-skill',
    'description: Use when auditing API contracts before release. Never use for CSS tweaks.',
    '---',
    '# Good Skill',
    '禁止运行 `rm -rf` 清理目录；确认后再操作。',
  ].join('\n'));
  writeFileSync(join(goodDir, 'test-prompts.json'), JSON.stringify([
    { id: 'd1', split: 'dev', prompt: 'check api' },
    { id: 'h1', split: 'holdout', prompt: 'check schema' },
  ]));

  const res = checkSkills([temp]);
  assert.equal(res.evidenceLevel, 'E0');
  assert.equal(res.ok, false);
  const bad = res.skills.find(s => s.skill === 'bad-skill');
  const badRules = new Set(bad.findings.map(f => f.rule));
  assert.ok(badRules.has('description-too-short'));
  assert.ok(badRules.has('description-trigger-cue'));
  assert.ok(badRules.has('reference-broken'));
  assert.ok(badRules.has('reference-unreferenced'));
  assert.ok(badRules.has('no-hardcoded-secrets'));
  assert.ok(badRules.has('no-personal-paths'));
  assert.ok(badRules.has('unguarded-destructive-cmd'));
  assert.ok(badRules.has('soft-hedging-words'));

  const good = res.skills.find(s => s.skill === 'good-skill');
  assert.equal(good.summary.errors, 0);
  assert.equal(good.summary.warnings, 0);
  assert.equal(good.summary.info, 0);
});

test('pairOutputs scrubs paths/traces and tallyVotes enforces keep/revert ratchet rules', t => {
  const temp = mkdtempSync(join(tmpdir(), 'skill-eval-e2-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));

  const oldDir = join(temp, 'runs/s0');
  const newDir = join(temp, 'runs/s1');
  mkdirSync(join(oldDir, 't1'), { recursive: true });
  mkdirSync(join(newDir, 't1'), { recursive: true });
  writeFileSync(join(oldDir, 't1/out.md'), `Output from ${oldDir}/t1 and runs/s0/t1 and D:\\custom\\redact\\s0\\SKILL.md`);
  writeFileSync(join(oldDir, 't1/transcript.jsonl'), '{"secret":true}\n');
  writeFileSync(join(newDir, 't1/out.md'), `Improved from ${newDir}/t1`);

  const outDir = join(temp, 'blind');
  const keyPath = join(temp, 'keys/r1.json');

  // Key inside outDir must be rejected
  assert.throws(() => pairOutputs({ aDir: oldDir, bDir: newDir, outDir, keyPath: join(outDir, 'key.json') }), /outside/);

  pairOutputs({ aDir: oldDir, bDir: newDir, outDir, keyPath, judges: 3, seed: 42, redact: ['D:/custom/redact'] });
  assert.equal(existsSync(join(outDir, 'j1/t1/A/transcript.jsonl')), false);
  assert.equal(existsSync(join(outDir, 'j1/t1/B/transcript.jsonl')), false);
  const scrubbedA = readFileSync(join(outDir, 'j1/t1/A/out.md'), 'utf8');
  const scrubbedB = readFileSync(join(outDir, 'j1/t1/B/out.md'), 'utf8');
  assert.equal((scrubbedA + scrubbedB).includes('runs/s0'), false);
  assert.equal((scrubbedA + scrubbedB).includes('runs/s1'), false);
  assert.equal((scrubbedA + scrubbedB).includes('D:\\custom\\redact'), false);

  const key = JSON.parse(readFileSync(keyPath, 'utf8'));
  const votesDir = join(temp, 'votes');
  mkdirSync(votesDir, { recursive: true });
  // Make all 3 judges pick whichever letter maps to 'new'
  for (const jId of ['j1', 'j2', 'j3']) {
    const newLetter = key.judges[jId].t1.A === 'new' ? 'A' : 'B';
    writeFileSync(join(votesDir, `${jId}.json`), JSON.stringify({
      votes: [{ test: 't1', winner: newLetter, checksA: 2, checksB: 2 }],
    }));
  }
  const keepRes = tallyVotes({ keyPath, votesDir });
  assert.equal(keepRes.decision, 'keep');
  assert.equal(keepRes.totals.wins, 1);

  // Tie + shorter SKILL.md => keep; Tie + longer => revert
  const oldSkill = join(temp, 'old.md');
  const shortSkill = join(temp, 'short.md');
  const longSkill = join(temp, 'long.md');
  writeFileSync(oldSkill, 'a'.repeat(200));
  writeFileSync(shortSkill, 'a'.repeat(120));
  writeFileSync(longSkill, 'a'.repeat(260));
  for (const jId of ['j1', 'j2', 'j3']) {
    writeFileSync(join(votesDir, `${jId}.json`), JSON.stringify({
      votes: [{ test: 't1', winner: 'tie', checksA: 2, checksB: 2 }],
    }));
  }
  assert.equal(tallyVotes({ keyPath, votesDir, oldSkillPath: oldSkill, newSkillPath: shortSkill }).decision, 'keep');
  assert.equal(tallyVotes({ keyPath, votesDir, oldSkillPath: oldSkill, newSkillPath: longSkill }).decision, 'revert');

  // Check regression forces revert even when judge votes for new
  for (const jId of ['j1', 'j2', 'j3']) {
    const newLetter = key.judges[jId].t1.A === 'new' ? 'A' : 'B';
    writeFileSync(join(votesDir, `${jId}.json`), JSON.stringify({
      votes: [{ test: 't1', winner: newLetter, checksA: newLetter === 'A' ? 1 : 2, checksB: newLetter === 'B' ? 1 : 2 }],
    }));
  }
  assert.equal(tallyVotes({ keyPath, votesDir }).decision, 'revert');
});
