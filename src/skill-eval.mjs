import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, copyFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

const SKIP_DIRS = new Set(['.git', 'node_modules', '_archive', '.trash', 'synced', '__pycache__']);
const TRACE_FILES = new Set(['transcript.jsonl', 'transcript_full.jsonl', 'trace.log', 'events.jsonl']);
const WHEN_CUES = [
  'use when', 'use on', 'use for', 'when ', 'trigger',
  '触发', '时用', '时使用', '时触发', '适用于', '当用户', '说「', '说"',
];
const SOFT_WORDS = ['可以考虑', '视情况', '根据情况', '灵活把握', '酌情', 'as appropriate', 'if needed', 'as needed'];
const SECRET_RE = /\b(?:sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{30,}|xox[bp]-[A-Za-z0-9-]{20,})|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;
const HOME_PATH_RE = /(?:\/Users\/(?!you\b|me\b|name\b|xxx\b|username\b|user\b|<)[A-Za-z0-9_.-]+\/|\/home\/(?!user\b|<)[a-z0-9_.-]+\/|C:\\Users\\(?!<|user\b|you\b|name\b)[^\\\s"']+\\|C:\/Users\/(?!<|user\b|you\b|name\b)[^\/\s"']+\/)/;
const RISKY_RE = /\brm\s+(?:-[a-z]*\s+)*-[a-z]*(?:r[a-z]*f|f[a-z]*r)|\brm\s+-r\s+-f|git\s+reset\s+--hard|git\s+clean\s+-[a-z]*f|push\s+(?:--force|-f)\b|--no-verify|DROP\s+TABLE|shutil\.rmtree|curl[^\n|]*\|\s*(?:ba)?sh/i;
const GUARD_WORDS = ['确认', 'confirm', '禁止', '不要', '不许', 'never', "don't", 'do not', 'avoid', '禁用', '🔴', 'STOP', 'CHECKPOINT'];
const REF_PATH_RE = /(?<![\w/.-])((?:references|reference|scripts|assets|templates|agents|examples)\/[\w./-]+\.[A-Za-z0-9]{1,5})/g;
const LOCAL_MD_BACKTICK_RE = /`([A-Za-z0-9_.-]+\.md)`/g;
const FIRST_PERSON_RE = /^(?:i |i'm |you can |我可以|我能|我是)/i;

function safeRealpath(target) {
  try { return realpathSync(target); } catch { return resolve(target); }
}

function splitFrontmatter(text) {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---')) return { fm: null, body: normalized, bodyOffset: 0 };
  const rest = normalized.slice(3);
  const m = rest.match(/\n---\s*(?:\n|$)/);
  if (!m) return { fm: null, body: normalized, bodyOffset: 0 };
  const fm = rest.slice(0, m.index).replace(/^\n/, '');
  const body = rest.slice(m.index + m[0].length);
  const bodyOffset = normalized.slice(0, 3 + m.index + m[0].length).split('\n').length - 1;
  return { fm, body, bodyOffset };
}

function readField(fm, key) {
  const lines = fm.split('\n');
  const keyRe = new RegExp(`^${key}:\\s*(.*)$`);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(keyRe);
    if (!m) continue;
    let val = m[1].trim();
    if (val === '' || val[0] === '>' || val[0] === '|') {
      const block = [];
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].trim() && !/^[ \t]/.test(lines[j])) break;
        if (lines[j].trim()) block.push(lines[j].trim());
      }
      return block.join(' ');
    }
    if (val.length >= 2 && val[0] === val.at(-1) && (val[0] === '"' || val[0] === "'")) {
      return val.slice(1, -1);
    }
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].trim() || !/^[ \t]/.test(lines[j])) break;
      val += ' ' + lines[j].trim();
    }
    return val;
  }
  return null;
}

export function discoverSkills(targets) {
  const found = new Map();
  const walk = (dir, depth) => {
    if (depth > 3 || !existsSync(dir)) return;
    const skillMd = join(dir, 'SKILL.md');
    if (existsSync(skillMd)) {
      const real = safeRealpath(dir);
      if (!found.has(real)) found.set(real, dir);
      return;
    }
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const next = join(dir, entry.name);
      try { if (!statSync(next).isDirectory()) continue; } catch { continue; }
      walk(next, depth + 1);
    }
  };
  for (const t of targets) walk(resolve(t), 0);
  return [...found.values()].sort();
}

export function checkSkillDir(skillDir) {
  const dir = resolve(skillDir);
  const mdPath = join(dir, 'SKILL.md');
  const buf = readFileSync(mdPath);
  const text = buf.toString('utf8');
  const { fm, body, bodyOffset } = splitFrontmatter(text);
  const bodyLines = body ? body.split('\n').length : 0;
  const findings = [];
  const add = (rule, severity, message) => findings.push({ rule, severity, message });

  let name = null;
  let desc = null;
  if (fm === null) {
    add('frontmatter-missing', 'error', 'Missing YAML frontmatter; host runtimes cannot discover name/description.');
  } else {
    name = readField(fm, 'name');
    desc = readField(fm, 'description');
    if (!name) add('frontmatter-name', 'error', 'Frontmatter missing name.');
    else if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64) {
      add('frontmatter-name', 'warn', `Skill name '${name}' should be kebab-case <= 64 chars.`);
    }
    if (!desc) {
      add('frontmatter-description', 'error', 'Frontmatter missing description.');
    } else {
      const low = desc.toLowerCase();
      if (desc.length > 1024) add('description-too-long', 'error', `Description is ${desc.length} chars (> 1024 limit).`);
      if (desc.length < 30) add('description-too-short', 'warn', `Description is only ${desc.length} chars; clarify purpose and trigger scope.`);
      const hasCue = WHEN_CUES.some(cue => low.includes(cue));
      if (!hasCue) add('description-trigger-cue', 'warn', 'Description lacks explicit trigger cues (e.g., Use when / 触发 / 适用于 / 当用户).');
      else if (desc.length > 250 && !WHEN_CUES.some(cue => low.slice(0, 250).includes(cue))) {
        add('description-trigger-position', 'info', 'Trigger cues appear after char 250; some runtimes truncate long descriptions.');
      }
      if (FIRST_PERSON_RE.test(low)) {
        add('description-perspective', 'warn', 'Description uses first/second person; write in third person.');
      }
    }
  }

  if (bodyLines > 500) {
    add('body-length', 'warn', `Body has ${bodyLines} lines (> 500); move branch details into references/.`);
  }

  // Reference reachability
  const refs = new Set();
  for (const m of body.matchAll(REF_PATH_RE)) refs.add(m[1]);
  for (const ref of [...refs].sort()) {
    if (!existsSync(join(dir, ref))) {
      add('reference-broken', 'warn', `Referenced companion file does not exist: ${ref}`);
    }
  }
  for (const sub of ['references', 'reference']) {
    const subDir = join(dir, sub);
    if (!existsSync(subDir)) continue;
    for (const entry of readdirSync(subDir, { withFileTypes: true })) {
      if (entry.isFile() && !entry.name.startsWith('.') && !body.includes(entry.name)) {
        add('reference-unreferenced', 'info', `${sub}/${entry.name} is never mentioned in SKILL.md.`);
      }
    }
  }

  // Scan body lines for secrets, personal paths, unguarded destructive commands
  const lines = body.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const lineNo = bodyOffset + i + 1;
    const line = lines[i];
    if (SECRET_RE.test(line)) add('no-hardcoded-secrets', 'error', `Line ${lineNo}: potential hardcoded secret or private key.`);
    if (HOME_PATH_RE.test(line)) add('no-personal-paths', 'warn', `Line ${lineNo}: machine-specific personal path reduces portability.`);
    if (RISKY_RE.test(line)) {
      const ctx = lines.slice(Math.max(0, i - 1), i + 2).join(' ').toLowerCase();
      if (!GUARD_WORDS.some(g => ctx.includes(g.toLowerCase()))) {
        add('unguarded-destructive-cmd', 'warn', `Line ${lineNo}: destructive command without adjacent confirmation/prohibition guard.`);
      }
    }
  }

  // Scan companion scripts & references for secrets and personal paths
  for (const sub of ['references', 'reference', 'scripts']) {
    const subDir = join(dir, sub);
    if (!existsSync(subDir)) continue;
    const stack = [subDir];
    while (stack.length) {
      const cur = stack.pop();
      for (const entry of readdirSync(cur, { withFileTypes: true })) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = join(cur, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile() && statSync(full).size <= 1_000_000) {
          const content = readFileSync(full, 'utf8');
          const rel = relative(dir, full).replace(/\\/g, '/');
          if (SECRET_RE.test(content)) add('no-hardcoded-secrets', 'error', `${rel}: potential hardcoded secret.`);
          if (HOME_PATH_RE.test(content)) add('no-personal-paths', 'warn', `${rel}: machine-specific personal path.`);
        }
      }
    }
  }

  // Soft hedging words
  const softCount = SOFT_WORDS.reduce((acc, w) => acc + (body.split(w).length - 1), 0);
  if (softCount >= 3) {
    add('soft-hedging-words', 'info', `${softCount} hedging phrases (e.g., 可以考虑/视情况/if needed); tighten into explicit rules or drop.`);
  }

  // Test prompt suite check
  const testPrompts = join(dir, 'test-prompts.json');
  let promptCount = 0;
  if (!existsSync(testPrompts)) {
    add('missing-eval-prompts', 'info', 'No test-prompts.json found for E2 behavioral verification.');
  } else {
    try {
      const parsed = JSON.parse(readFileSync(testPrompts, 'utf8'));
      if (!Array.isArray(parsed)) throw new Error('must be array');
      promptCount = parsed.length;
      const holdout = parsed.filter(item => item && item.split === 'holdout').length;
      if (holdout === 0) add('missing-holdout-split', 'info', `test-prompts.json has ${promptCount} prompts but 0 holdout items.`);
    } catch {
      add('invalid-eval-prompts', 'warn', 'test-prompts.json is not valid JSON array.');
    }
  }

  const errors = findings.filter(f => f.severity === 'error').length;
  const warnings = findings.filter(f => f.severity === 'warn').length;
  const info = findings.filter(f => f.severity === 'info').length;
  return {
    skill: name || basename(dir),
    path: dir,
    bytes: buf.length,
    lines: bodyLines,
    descChars: desc ? desc.length : 0,
    promptCount,
    summary: { errors, warnings, info },
    findings,
  };
}

export function checkSkills(targets) {
  const dirs = discoverSkills(targets);
  if (!dirs.length) throw new Error(`No SKILL.md found under: ${targets.join(', ')}`);
  const skills = dirs.map(checkSkillDir).sort((a, b) =>
    (b.summary.errors - a.summary.errors) || (b.summary.warnings - a.summary.warnings) || a.skill.localeCompare(b.skill),
  );
  const errors = skills.reduce((s, r) => s + r.summary.errors, 0);
  const warnings = skills.reduce((s, r) => s + r.summary.warnings, 0);
  const info = skills.reduce((s, r) => s + r.summary.info, 0);
  return {
    schemaVersion: 1,
    evidenceLevel: 'E0',
    note: 'E0 static check inspects files only; keep/revert decisions require E2 blind behavioral runs.',
    ok: errors === 0,
    summary: { skills: skills.length, errors, warnings, info },
    skills,
  };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function copyAndScrub(srcDir, dstDir, redactions) {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) || TRACE_FILES.has(entry.name)) continue;
    const src = join(srcDir, entry.name);
    const dst = join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyAndScrub(src, dst, redactions);
    } else if (entry.isFile()) {
      const size = statSync(src).size;
      if (size <= 2_000_000 && /\.(?:md|txt|json|js|mjs|ts|py|yml|yaml|html|css|csv|log)$/i.test(entry.name)) {
        let text = readFileSync(src, 'utf8');
        for (const r of redactions) {
          text = text.replace(new RegExp(escapeRegex(r) + '[^\\s"\'`),>\\]，。；]*', 'g'), '<REDACTED_PATH>');
        }
        text = text.replace(/\b(in|runs)\/(?:s\d+|x|bare|old|new|cand)(?:-holdout)?\b/gi, '$1/<GROUP>');
        writeFileSync(dst, text, 'utf8');
      } else {
        copyFileSync(src, dst);
      }
    }
  }
}

export function pairOutputs({ aDir, bDir, outDir, keyPath, judges = 3, seed = 20261217, redact = [], tests = null }) {
  const aRoot = resolve(aDir);
  const bRoot = resolve(bDir);
  const outRoot = resolve(outDir);
  const keyFile = resolve(keyPath);
  const relKey = relative(outRoot, keyFile);
  if (relKey === '' || (!relKey.startsWith('..') && !isAbsolute(relKey))) {
    throw new Error(`Key file (${keyFile}) must live outside the judge-visible --out directory (${outRoot}).`);
  }

  const aTests = new Set(readdirSync(aRoot, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name));
  const bTests = new Set(readdirSync(bRoot, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name));
  const allow = tests ? new Set(tests) : null;
  const matched = [...aTests].filter(t => bTests.has(t) && (!allow || allow.has(t))).sort();
  if (!matched.length) throw new Error(`No matching test subdirectories found in both ${aRoot} and ${bRoot}.`);

  if (existsSync(outRoot)) rmSync(outRoot, { recursive: true, force: true });
  mkdirSync(outRoot, { recursive: true });
  mkdirSync(dirname(keyFile), { recursive: true });

  const expandSlashes = s => [s, s.replace(/\\/g, '/'), s.replace(/\//g, '\\')];
  const redactions = [...new Set([aRoot, bRoot, ...redact.filter(Boolean)].flatMap(expandSlashes))]
    .sort((x, y) => y.length - x.length);
  const rng = mulberry32(Number(seed) || 20261217);
  const key = { schemaVersion: 1, seed: Number(seed) || 20261217, tests: matched, judges: {} };

  for (let j = 1; j <= judges; j++) {
    const jId = `j${j}`;
    key.judges[jId] = {};
    for (const testId of matched) {
      const flip = rng() >= 0.5;
      key.judges[jId][testId] = flip ? { A: 'new', B: 'old' } : { A: 'old', B: 'new' };
      const pairBase = join(outRoot, jId, testId);
      copyAndScrub(join(flip ? bRoot : aRoot, testId), join(pairBase, 'A'), redactions);
      copyAndScrub(join(flip ? aRoot : bRoot, testId), join(pairBase, 'B'), redactions);
    }
  }

  writeFileSync(keyFile, `${JSON.stringify(key, null, 2)}\n`, 'utf8');
  return { schemaVersion: 1, outDir: outRoot, keyPath: keyFile, judges, tests: matched };
}

export function tallyVotes({ keyPath, votesDir, oldSkillPath = null, newSkillPath = null }) {
  const key = JSON.parse(readFileSync(resolve(keyPath), 'utf8'));
  const vDir = resolve(votesDir);
  const voteFiles = readdirSync(vDir).filter(f => f.endsWith('.json')).sort();
  if (!voteFiles.length) throw new Error(`No vote JSON files found in ${vDir}.`);

  const perTest = {};
  for (const t of key.tests) perTest[t] = { newWins: 0, oldWins: 0, ties: 0, checksOld: [], checksNew: [], factualIssues: [] };

  for (const file of voteFiles) {
    const jId = basename(file, '.json');
    const jMap = key.judges[jId];
    if (!jMap) throw new Error(`Vote file ${file} does not match any judge ID in key (${Object.keys(key.judges).join(', ')}).`);
    const payload = JSON.parse(readFileSync(join(vDir, file), 'utf8'));
    const votes = Array.isArray(payload) ? payload : payload.votes;
    if (!Array.isArray(votes)) throw new Error(`Vote file ${file} must contain a JSON array or { votes: [...] }.`);
    for (const v of votes) {
      const map = jMap[v.test];
      if (!map) continue;
      const bucket = perTest[v.test];
      const w = String(v.winner || '').toUpperCase();
      if (w === 'TIE') bucket.ties += 1;
      else if (w === 'A' || w === 'B') {
        if (map[w] === 'new') bucket.newWins += 1;
        else bucket.oldWins += 1;
      } else {
        throw new Error(`Invalid winner '${v.winner}' in ${file} for test '${v.test}' (expected A, B, or tie).`);
      }
      if (typeof v.checksA === 'number' && typeof v.checksB === 'number') {
        bucket.checksOld.push(map.A === 'old' ? v.checksA : v.checksB);
        bucket.checksNew.push(map.A === 'new' ? v.checksA : v.checksB);
      }
      if (v.factualIssue) bucket.factualIssues.push({ judge: jId, issue: v.factualIssue });
    }
  }

  let wins = 0, losses = 0, ties = 0;
  let checksOldTotal = 0, checksNewTotal = 0;
  const factualIssues = [];
  const breakdown = {};
  for (const [t, b] of Object.entries(perTest)) {
    let outcome = 'tie';
    if (b.newWins > b.oldWins) { outcome = 'new'; wins += 1; }
    else if (b.oldWins > b.newWins) { outcome = 'old'; losses += 1; }
    else ties += 1;
    const avgOld = b.checksOld.length ? Math.round(b.checksOld.reduce((a, c) => a + c, 0) / b.checksOld.length) : 0;
    const avgNew = b.checksNew.length ? Math.round(b.checksNew.reduce((a, c) => a + c, 0) / b.checksNew.length) : 0;
    checksOldTotal += avgOld;
    checksNewTotal += avgNew;
    for (const fi of b.factualIssues) factualIssues.push({ test: t, ...fi });
    breakdown[t] = { outcome, newWins: b.newWins, oldWins: b.oldWins, ties: b.ties, checksOld: avgOld, checksNew: avgNew };
  }

  const oldBytes = oldSkillPath ? statSync(resolve(oldSkillPath)).size : null;
  const newBytes = newSkillPath ? statSync(resolve(newSkillPath)).size : null;
  const shorter = oldBytes !== null && newBytes !== null && newBytes < oldBytes;

  let decision = 'revert';
  let reason = 'No measurable gain over baseline; revert via git revert HEAD.';
  if (factualIssues.length > 0) {
    decision = 'verify_factual';
    reason = `${factualIssues.length} factual issue(s) flagged; verify against primary evidence before keeping.`;
  } else if (checksNewTotal < checksOldTotal) {
    decision = 'revert';
    reason = `Deterministic check regression (${checksOldTotal} -> ${checksNewTotal}).`;
  } else if (wins > losses) {
    decision = 'keep';
    reason = `New version strictly won (${wins}W/${ties}T/${losses}L) with no check regression.`;
  } else if (wins === losses && shorter) {
    decision = 'keep';
    reason = `Tied (${wins}W/${ties}T/${losses}L) with shorter SKILL.md (${oldBytes} B -> ${newBytes} B).`;
  }

  return {
    schemaVersion: 1,
    evidenceLevel: 'E2',
    decision,
    reason,
    totals: { wins, ties, losses, checksOld: checksOldTotal, checksNew: checksNewTotal },
    skillBytes: oldBytes !== null && newBytes !== null ? { old: oldBytes, new: newBytes, delta: newBytes - oldBytes } : null,
    factualIssues,
    breakdown,
  };
}
