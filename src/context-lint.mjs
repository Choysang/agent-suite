import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { inspectCommand, loadConfig } from './runtime.mjs';

const DEFAULT_MAX_ALWAYS_ON_BYTES = 8000;
const SECRET_PATTERN = /(?:sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/;

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex').slice(0, 12);
}

function walkMarkdown(root) {
  const out = [];
  if (!existsSync(root)) return out;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (['node_modules', '.git', 'backups', 'old_configs_backup'].includes(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) out.push(full);
    }
  }
  return out.sort();
}

function hasPathScope(text) {
  if (!text.startsWith('---')) return false;
  const parts = text.split('---');
  if (parts.length < 3) return false;
  return /^\s*(?:paths|globs)\s*:/m.test(parts[1]);
}

function resolveAtImports(filePath, text) {
  const imports = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(/^@([^\s]+)$/);
    if (!m) continue;
    const raw = m[1];
    const target = /^[A-Za-z]:[/\\]|^\//.test(raw) ? resolve(raw) : resolve(dirname(filePath), raw);
    if (existsSync(target)) imports.push(target);
  }
  return imports;
}

function safeRealpath(target) {
  try { return realpathSync(target); } catch { return resolve(target); }
}

export function lintContext(p, {
  maxAlwaysOnBytes = DEFAULT_MAX_ALWAYS_ON_BYTES,
  checkCliAvailable = cmd => inspectCommand(cmd, ['--version']).ok,
  extraSkillRoots = [],
} = {}) {
  const findings = [];
  const add = (rule, severity, path, message) => findings.push({ rule, severity, path, message });
  const env = p.env || {};
  const claudeDir = resolve(env.CLAUDE_CONFIG_DIR || join(p.home, '.claude'));
  const codexDir = resolve(env.CODEX_HOME || join(p.home, '.codex'));
  const codebuddyDir = resolve(env.CODEBUDDY_CONFIG_DIR || join(p.home, '.codebuddy'));
  const workbuddyDir = resolve(join(p.home, '.workbuddy-ai'));
  const geminiConfigDir = resolve(join(p.home, '.gemini/config'));
  const geminiAntigravityDir = resolve(join(p.home, '.gemini/antigravity'));
  const sharedAgentsDir = resolve(join(p.home, '.agents'));

  // 1. Rules directories audit (Claude + Antigravity)
  const rulesDirs = [
    { client: 'claude', dir: join(claudeDir, 'rules') },
    { client: 'antigravity', dir: join(geminiConfigDir, 'rules') },
  ];
  const claudeRootPath = join(claudeDir, 'CLAUDE.md');
  const claudeRootText = existsSync(claudeRootPath) ? readFileSync(claudeRootPath, 'utf8') : '';
  const hasTeamAgentRouting = /team-agent:.*routing:start/.test(claudeRootText);
  // Rule 0: Disallow unconditional @-imports of heavy routers or hook-only CLI docs in CLAUDE.md
  for (const line of claudeRootText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^@(?:[^\s]*[/\\])?(?:ROUTER\.md|RTK\.md)$/i.test(trimmed)) {
      add('rules-no-unconditional-imports', 'error', claudeRootPath, `Unconditional '${trimmed}' import injects unused text every turn; replace with a 1-line on-demand pointer or hook.`);
    }
  }
  const cliCache = new Map();
  const hasCli = cmd => {
    if (!cliCache.has(cmd)) cliCache.set(cmd, Boolean(checkCliAvailable(cmd)));
    return cliCache.get(cmd);
  };

  const unconditionalByClient = { claude: [], antigravity: [] };

  for (const { client, dir } of rulesDirs) {
    const mdFiles = walkMarkdown(dir);
    const seenHashes = new Map();
    for (const file of mdFiles) {
      const buf = readFileSync(file);
      const text = buf.toString('utf8');
      const rel = relative(dir, file).replace(/\\/g, '/');
      const base = basename(file).toLowerCase();
      const scoped = hasPathScope(text);

      // Rule 1: README / install guide mistakenly placed in rules/
      if (base === 'readme.md' || /^\s*\.\/install\.sh\b/m.test(text)) {
        add('rules-no-readme', 'error', file, `Non-rule README or install doc inside ${client} rules (${buf.length} B): ${rel}`);
      }

      // Rule 2: Exact byte duplicates inside rules/
      const digest = sha256(buf);
      if (seenHashes.has(digest)) {
        add('rules-no-byte-duplicates', 'error', file, `Byte-identical duplicate of ${seenHashes.get(digest)} (${buf.length} B)`);
      } else {
        seenHashes.set(digest, rel);
      }

      // Rule 3: Conflicting legacy model routing alongside team-agent routing
      if (client === 'claude' && hasTeamAgentRouting && !scoped && /Haiku 4\.5|Opus 4\.5|MAX_THINKING_TOKENS/.test(text)) {
        add('rules-no-conflicting-routing', 'error', file, `Obsolete model routing table conflicts with CLAUDE.md team-agent routing (${rel})`);
      }

      // Rule 4: Mandatory CLI instructions referencing missing executables
      if (!scoped) {
        unconditionalByClient[client].push({ file, bytes: buf.length, rel });
        if (/\bRun\s+`gh\s+search/i.test(text) && !hasCli('gh')) {
          add('rules-no-missing-cli-mandates', 'error', file, `Always-on rule mandates 'gh search' but 'gh' is not installed on PATH (${rel})`);
        }
      }

      // Rule 5: Hardcoded secret leak check
      if (SECRET_PATTERN.test(text)) {
        add('no-hardcoded-secrets', 'error', file, `Potential secret or private key material found in ${rel}`);
      }
    }
  }

  // 2. Always-on byte budget per client
  const clientBudgets = {};
  const measureClient = (client, rootFiles, extraRules = []) => {
    const counted = new Map();
    const visit = file => {
      const real = safeRealpath(file);
      if (counted.has(real) || !existsSync(file)) return;
      const buf = readFileSync(file);
      counted.set(real, { file, bytes: buf.length });
      if (client === 'claude') {
        for (const imp of resolveAtImports(file, buf.toString('utf8'))) visit(imp);
      }
    };
    for (const f of rootFiles) visit(f);
    for (const r of extraRules) visit(r.file);
    const totalBytes = [...counted.values()].reduce((s, item) => s + item.bytes, 0);
    clientBudgets[client] = { files: counted.size, bytes: totalBytes, budget: maxAlwaysOnBytes };
    if (totalBytes > maxAlwaysOnBytes) {
      add('always-on-byte-budget', 'error', rootFiles[0] || client, `${client} always-on context is ${totalBytes} B (> ${maxAlwaysOnBytes} B budget across ${counted.size} files)`);
    }
  };

  measureClient('claude', [join(claudeDir, 'CLAUDE.md')], unconditionalByClient.claude);
  measureClient('codex', [join(codexDir, 'AGENTS.md')]);
  measureClient('codebuddy', [join(codebuddyDir, 'CODEBUDDY.md')]);
  measureClient('antigravity', [join(geminiConfigDir, 'AGENTS.md')], unconditionalByClient.antigravity);

  // 3. Cross-client diverged skill copies (real directories with same skill name & different SKILL.md SHA)
  const skillRoots = [
    join(claudeDir, 'skills'),
    join(codexDir, 'skills'),
    join(codebuddyDir, 'skills'),
    join(workbuddyDir, 'skills'),
    join(geminiConfigDir, 'skills'),
    join(geminiAntigravityDir, 'skills'),
    join(sharedAgentsDir, 'skills'),
    ...extraSkillRoots.map(r => resolve(r)),
  ];
  const skillsByName = new Map();
  for (const sroot of skillRoots) {
    if (!existsSync(sroot)) continue;
    let entries;
    try { entries = readdirSync(sroot, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skillDir = join(sroot, entry.name);
      const skillMd = join(skillDir, 'SKILL.md');
      if (!existsSync(skillMd)) continue;
      const realDir = safeRealpath(skillDir);
      const digest = sha256(readFileSync(skillMd));
      if (!skillsByName.has(entry.name)) skillsByName.set(entry.name, new Map());
      skillsByName.get(entry.name).set(realDir, { path: skillMd, sha: digest });
    }
  }
  for (const [skillName, targets] of skillsByName.entries()) {
    if (targets.size <= 1) continue;
    const uniqueHashes = new Set([...targets.values()].map(v => v.sha));
    const pathsList = [...targets.values()].map(v => v.path);
    if (uniqueHashes.size > 1) {
      add('skills-no-diverged-copies', 'error', pathsList[0], `Skill '${skillName}' has ${targets.size} independent copies with diverged SKILL.md content: ${pathsList.join(' | ')}`);
    } else {
      add('skills-unlinked-duplicates', 'warn', pathsList[0], `Skill '${skillName}' has ${targets.size} unlinked identical copies (link to one canonical source): ${pathsList.join(' | ')}`);
    }
  }

  // 4. Repo guidelines check (if source root has guidelines/)
  const config = loadConfig(p);
  const guidelinesRoot = join(p.root, 'guidelines');
  if (existsSync(guidelinesRoot)) {
    for (const file of walkMarkdown(guidelinesRoot)) {
      const text = readFileSync(file, 'utf8');
      if (SECRET_PATTERN.test(text)) {
        add('no-hardcoded-secrets', 'error', file, `Potential secret in guideline template: ${relative(p.root, file)}`);
      }
    }
  }

  const errors = findings.filter(f => f.severity === 'error');
  const warnings = findings.filter(f => f.severity === 'warn');
  return {
    schemaVersion: 1,
    ok: errors.length === 0,
    maxAlwaysOnBytes,
    configuredVault: config?.vault || null,
    clientBudgets,
    summary: { errors: errors.length, warnings: warnings.length },
    findings,
  };
}
