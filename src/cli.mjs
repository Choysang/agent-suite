#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { paths, version, loadConfig, pythonCommand } from './runtime.mjs';
import { install } from './install.mjs';
import { doctor } from './doctor.mjs';
import { lintContext } from './context-lint.mjs';
import { checkSkills, pairOutputs, tallyVotes } from './skill-eval.mjs';

const help = `agent-suite — local agent tooling

  version [--json]                  Show implementation versions and source revision
  doctor [--json]                   Check runtimes, vault, and installed skill targets
  lint-context [--json] [--max-bytes N]  Lint agent-facing rules, skills, and context budgets
  skill-check [paths...] [--json]   Run zero-token E0 static lint on SKILL.md directories
  skill-pair --a <dir> --b <dir> --out <dir> --key <file> [--judges N] [--seed N] [--redact <str>]
                                    Create scrubbed blind A/B evaluation packs
  skill-tally --key <file> --votes <dir> [--old-skill <path>] [--new-skill <path>] [--json]
                                    Tally blind votes and apply keep/revert ratchet
  config [--json]                   Show the configured vault and installation paths
  install --vault <path>            Link an existing vault and agent skills to this source
    [--agents codex,claude,workbuddy,codebuddy] [--python <executable>]
    [--guidelines] [--guideline-style <full|compact|minimal>] [--dry-run]
  kb <args...>                      Run knowledge CLI with the configured vault
  handoff <args...>                 Run handoff CLI in the current working directory

Node.js 24+, Python 3.11+ with PyYAML, Git. Configuration: ~/.agent-suite/config.json
Independent module commands and Markdown data remain supported.\n`;

function forward(command, args) {
  const child = spawnSync(command, args, { stdio: 'inherit', windowsHide: true });
  if (child.error) throw child.error;
  return child.status ?? 1;
}

function main(args) {
  const p = paths();
  const [command, ...rest] = args;
  if (!command || ['help', '--help', '-h'].includes(command)) { console.log(help); return 0; }
  if (command === 'kb') {
    const config = loadConfig(p);
    const explicitVault = rest.some(arg => arg === '--vault' || arg.startsWith('--vault='));
    if (!config && !explicitVault && !rest.includes('--help')) throw new Error('Configure a vault with install, or supply kb --vault <path>.');
    return forward(pythonCommand(config), [join(p.root, 'knowledge/.agents/skills/kb/scripts/kb.py'), ...(!explicitVault && config ? ['--vault', config.vault] : []), ...rest]);
  }
  if (command === 'handoff') return forward(process.execPath, [join(p.root, 'handoff/src/faces/cli.ts'), ...rest]);
  const { values, positionals } = parseArgs({ args: rest, options: {
    json: { type: 'boolean' }, vault: { type: 'string' }, agents: { type: 'string' }, python: { type: 'string' },
    guidelines: { type: 'boolean' }, 'guideline-style': { type: 'string' }, 'dry-run': { type: 'boolean' }, 'max-bytes': { type: 'string' },
    a: { type: 'string' }, b: { type: 'string' }, out: { type: 'string' }, key: { type: 'string' }, votes: { type: 'string' },
    judges: { type: 'string' }, seed: { type: 'string' }, redact: { type: 'string', multiple: true }, tests: { type: 'string' },
    'old-skill': { type: 'string' }, 'new-skill': { type: 'string' },
  }, strict: true, allowPositionals: command === 'skill-check' });
  if (command === 'version' || command === '--version') {
    const result = version(p);
    console.log(values.json ? JSON.stringify(result, null, 2) : `agent-suite ${result.suite}\nhandoff ${result.handoff}\nsource ${result.revision || 'archive'}${result.modified ? ' (modified)' : ''}\n${result.sourceRoot}`);
    return 0;
  }
  if (command === 'install') {
    const result = install(p, { vault: values.vault, agents: values.agents?.split(',').map(value => value.trim()), python: values.python, guidelines: values.guidelines, guidelineStyle: values['guideline-style'], dryRun: values['dry-run'] });
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  if (command === 'config') {
    const config = loadConfig(p);
    if (!config) throw new Error('Configure a vault with agent-suite install --vault <path>.');
    const { schemaVersion, vault, agents, python, sourceRoot, guidelines = false, guidelineStyle = 'full' } = config;
    const result = { schemaVersion, vault, agents, python, sourceRoot, guidelines, guidelineStyle };
    console.log(values.json ? JSON.stringify(result, null, 2) : `vault ${vault}\nsource ${sourceRoot}\nagents ${agents.join(',')}\nguidelines ${guidelines}\nguidelineStyle ${guidelineStyle}`);
    return 0;
  }
  if (command === 'doctor') {
    const result = doctor(p);
    console.log(values.json ? JSON.stringify(result, null, 2) : `${result.checks.map(check => `${check.status === 'ok' ? 'OK' : 'ERROR'} ${check.id}: ${check.observed}${check.action ? `\n  ${check.action}` : ''}`).join('\n')}\n${result.hostRuntime}`);
    return result.ok ? 0 : 1;
  }
  if (command === 'lint-context') {
    const maxAlwaysOnBytes = values['max-bytes'] ? Number(values['max-bytes']) : undefined;
    const result = lintContext(p, maxAlwaysOnBytes ? { maxAlwaysOnBytes } : {});
    console.log(values.json ? JSON.stringify(result, null, 2) : `${result.findings.map(f => `${f.severity.toUpperCase()} [${f.rule}] ${f.message}`).join('\n') || 'OK: zero context-lint findings.'}\nErrors: ${result.summary.errors}, Warnings: ${result.summary.warnings}`);
    return result.ok ? 0 : 1;
  }
  if (command === 'skill-check') {
    const targets = positionals.length ? positionals : [join(p.root, 'knowledge/.agents/skills'), join(p.root, 'handoff/skill')];
    const result = checkSkills(targets);
    if (values.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`E0 Skill Check (${result.summary.skills} skills): ${result.summary.errors} errors, ${result.summary.warnings} warnings, ${result.summary.info} info`);
      for (const s of result.skills) {
        console.log(`  ${s.skill} (${s.lines}L, ${s.bytes}B): E=${s.summary.errors} W=${s.summary.warnings} I=${s.summary.info}`);
        for (const f of s.findings) if (f.severity !== 'info') console.log(`    [${f.severity.toUpperCase()}] ${f.rule}: ${f.message}`);
      }
    }
    return result.ok ? 0 : 1;
  }
  if (command === 'skill-pair') {
    if (!values.a || !values.b || !values.out || !values.key) throw new Error('skill-pair requires --a, --b, --out, and --key.');
    const result = pairOutputs({
      aDir: values.a, bDir: values.b, outDir: values.out, keyPath: values.key,
      judges: values.judges ? Number(values.judges) : 3,
      seed: values.seed ? Number(values.seed) : 20261217,
      redact: values.redact || [],
      tests: values.tests ? values.tests.split(',').map(v => v.trim()).filter(Boolean) : null,
    });
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  if (command === 'skill-tally') {
    if (!values.key || !values.votes) throw new Error('skill-tally requires --key and --votes.');
    const result = tallyVotes({ keyPath: values.key, votesDir: values.votes, oldSkillPath: values['old-skill'], newSkillPath: values['new-skill'] });
    console.log(values.json ? JSON.stringify(result, null, 2) : `E2 Ratchet: ${result.decision.toUpperCase()} (${result.totals.wins}W/${result.totals.ties}T/${result.totals.losses}L) — ${result.reason}`);
    return 0;
  }
  throw new Error(`Unknown command: ${command}. Run agent-suite --help.`);
}

try { process.exitCode = main(process.argv.slice(2)); }
catch (error) { console.error(`agent-suite: ${error.message}`); process.exitCode = 1; }
