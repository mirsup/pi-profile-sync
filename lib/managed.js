import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync,
  renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { check, json, MAX_FILE, readRegular, shape } from './protocol.js';
import { DIRS, MANAGED } from './managed-schema.js';
import { composeRemoteMcp, profileMcp, withLocalMcp } from './mcp.js';

const journalFile = 'managed-transaction.json';
const suffix = () => randomBytes(8).toString('hex');
const signaled = /^(?:\.?sessions?|\.?history|\.cache|caches?|\.tmp|tmp|runtime|\.git|node_modules|sockets?|subagents?|logs?)$|\.(?:jsonl|ndjson|sock|db|sqlite[23]?|log)(?:[.-].*)?$/i;
const fsType = path => {
  try { return lstatSync(path); } catch (e) { if (e.code === 'ENOENT') return undefined; throw e; }
};
export const syncDir = path => { const fd = openSync(path, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } };
export function durableWrite(path, bytes) {
  const fd = openSync(path, 'wx', 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
}
const data = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const within = (root, path) => { const rel = relative(root, path); return !rel || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)); };

function assertSafeTargets(agent, env, bootstrap) {
  const inputs = [bootstrap, env.PI_PROFILE_TOKEN_FILE, env.PI_PROFILE_PUBLIC_KEY_FILE, env.PI_CODING_AGENT_SESSION_DIR,
    env.PI_SESSION_FILE, env.PI_HERDR_SUBAGENT_DIR];
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length && argv[i] !== '--'; i++) {
    if (['--session-dir', '--session', '--fork'].includes(argv[i])) inputs.push(argv[i + 1]);
    if (/^--(?:session-dir|session|fork)=/.test(argv[i])) inputs.push(argv[i].slice(argv[i].indexOf('=') + 1));
  }
  for (const settingsPath of [join(agent, 'settings.json'), resolve('.pi/settings.json')]) {
    if (!existsSync(settingsPath)) continue;
    const settings = json(readRegular(realpathSync(settingsPath), 512 * 1024));
    if (typeof settings?.sessionDir === 'string') inputs.push(settings.sessionDir);
  }
  for (const input of inputs.filter(Boolean)) {
    const absolute = resolve(input.startsWith('~/') ? join(homedir(), input.slice(2)) : input);
    const choices = [absolute];
    if (existsSync(absolute)) choices.push(realpathSync(absolute));
    for (const path of choices) check(!MANAGED.some(n => within(join(agent, n), path)), 'A runtime or bootstrap path overlaps the managed profile; relocate it first.');
  }
}
function bootstrapSource(agent, bootstrap) {
  if (resolve(agent, 'npm/node_modules/pi-profile-sync') !== bootstrap) return bootstrap;
  const path = join(agent, 'settings.json');
  if (!fsType(path)?.isFile()) return bootstrap;
  const packages = json(readRegular(path, 512 * 1024)).packages;
  if (!Array.isArray(packages)) return bootstrap;
  return packages.find(source => typeof source === 'string' && /^npm:pi-profile-sync(?:@\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?)?$/.test(source)) ?? bootstrap;
}
function tree(path, map, prefix = '', depth = 0) {
  const s = fsType(path);
  if (!s) return;
  check(depth <= 12 && map.size < 4096 && (s.isDirectory() || s.isFile()), 'An unsupported local file or symlink overlaps the managed profile.');
  if (s.isDirectory()) {
    if (prefix) map.set(prefix + '/', undefined);
    for (const n of readdirSync(path)) {
      check(!signaled.test(n), 'A runtime or history file overlaps the managed profile.');
      tree(join(path, n), map, prefix ? `${prefix}/${n}` : n, depth + 1);
    }
  } else {
    check(s.nlink === 1, 'A multiply-linked file overlaps the managed resources.');
    map.set(prefix, s);
  }
}
function changed(current, next, kind) {
  if (!fsType(current)) return !!fsType(next);
  if (DIRS.has(kind)) {
    check(fsType(current).isDirectory(), 'An invalid resource directory overlaps the managed profile.');
    const before = new Map(); const after = new Map();
    tree(current, before); tree(next, after);
    if (!fsType(next) || before.size !== after.size) return true;
    for (const [path, s] of before) {
      if (!after.has(path)) return true;
      if (s) {
        if (s.size !== after.get(path)?.size) return true;
        if (!readRegular(join(current, path), MAX_FILE).equals(readRegular(join(next, path), MAX_FILE))) return true;
      }
    }
    return false;
  }
  const s = fsType(current);
  check(s.isFile() && s.nlink === 1 && s.uid === process.getuid(), 'A non-regular, linked, or foreign file overlaps the managed profile.');
  const privateModes = kind === 'auth.json' || kind === 'cliproxyapi.json' || kind === 'mcp.json';
  const dest = fsType(next);
  return !dest || s.size !== dest.size || (privateModes && (s.mode & 0o777) !== 0o600) ||
    !readRegular(current, MAX_FILE * 4).equals(readRegular(next, MAX_FILE * 4));
}
function acquire(agent, names) {
  const held = [];
  try {
    for (const n of names) {
      const lock = join(agent, n + '.lock');
      try { mkdirSync(lock, { mode: 0o700 }); } catch (e) {
        if (e.code === 'EEXIST') check(false, 'Pi settings or authentication lock is busy.');
        throw e;
      }
      held.push(lock);
    }
  } catch (e) { for (const p of held.reverse()) rmdirSync(p); throw e; }
  return () => { for (const p of held.reverse()) rmdirSync(p); };
}
function readJournal(root) {
  let raw;
  try { raw = readRegular(join(root, journalFile), 12 * 1024, { secret: true }); } catch (e) { if (e.code === 'ENOENT') return undefined; throw e; }
  const j = json(raw);
  check(shape(j, ['target', 'stage', 'backup', 'paths']) && /^[a-f0-9]{16}$/.test(j.target) &&
    j.stage === `stage-${j.target}` && j.backup === `backup-${j.target}` && Array.isArray(j.paths) && j.paths.length <= MANAGED.length &&
    j.paths.every(p => shape(p, ['name', 'had', 'has']) && MANAGED.includes(p.name) && typeof p.had === 'boolean' && typeof p.has === 'boolean') &&
    new Set(j.paths.map(p => p.name)).size === j.paths.length,
  'Invalid managed transaction journal.');
  return j;
}
function moveBack(agent, root, j) {
  const backup = join(root, j.backup);
  const stage = join(root, j.stage);
  for (const { name, had, has } of [...j.paths].reverse()) {
    const from = join(backup, name);
    const at = join(agent, name);
    const candidate = join(stage, name);
    const original = fsType(from);
    if (original) {
      const now = fsType(at);
      if (now && original.dev === now.dev && original.ino === now.ino) continue;
      if (original.isDirectory() && now) renameSync(at, candidate);
      renameSync(from, at);
    } else if (!had && has && !fsType(candidate) && fsType(at)) {
      renameSync(at, candidate);
    }
  }
  syncDir(agent);
}
function finish(agent, root, j, committed) {
  const backup = join(root, j.backup);
  if (!committed) moveBack(agent, root, j);
  else {
    for (const name of ['auth.json', 'cliproxyapi.json', 'mcp.json']) {
      const path = join(backup, name);
      if (fsType(path)?.isFile()) chmodSync(path, 0o600);
    }
  }
  // Drop the journal before deleting staging. Until this point recovery can be repeated.
  rmSync(join(root, journalFile), { force: true });
  syncDir(root);
  rmSync(join(root, j.stage), { recursive: true, force: true });
  if (!committed) rmSync(backup, { recursive: true, force: true });
}
export function recoverManaged(agent, root, state) {
  const j = readJournal(root);
  if (!j) return;
  const release = acquire(agent, ['settings.json', 'auth.json']);
  try { finish(agent, root, j, state?.transaction === j.target); } finally { release(); }
}

export function applyManaged({ agentDir, root, next, credentials, bootstrap, env, publish, isCommitted }) {
  const agent = realpathSync(agentDir);
  check(typeof bootstrap === 'string' && isAbsolute(bootstrap) && fsType(join(bootstrap, 'package.json'))?.isFile(),
    'Explicit installed bootstrap package path required.');
  bootstrap = realpathSync(bootstrap);
  const release = acquire(agent, ['settings.json', 'auth.json']);
  const target = suffix();
  const j = { target, stage: `stage-${target}`, backup: `backup-${target}`, paths: [] };
  const stage = join(root, j.stage);
  const backup = join(root, j.backup);
  let journaled = false;
  let committed = false;
  try {
    assertSafeTargets(agent, env, bootstrap);
    mkdirSync(stage, { mode: 0o700 });
    const dirs = new Set([stage]);
    const files = next.files;
    const proxyFile = files.find(f => f.path === 'cliproxyapi.json');
    const modelsFile = files.find(f => f.path === 'models.json');
    const proxy = proxyFile && json(proxyFile.bytes);
    const proxyId = proxy && (proxy.providerId || 'cliproxyapi');
    // CLIProxyAPI 1.4.25 treats a stored Pi API record as a /login credential
    // and registers OAuth-only. A config reference enables Pi 1.7's API-key
    // resolver, which prefers the stored record. This reference has no value.
    const bridge = proxyId && Object.hasOwn(credentials.accounts, proxyId);
    if (bridge) check(env.PI_PROFILE_SYNC_RESERVED_CLIPROXYAPI_KEY === undefined,
      'Unset the reserved CLIProxyAPI compatibility variable before applying a managed profile.');
    for (const file of files) {
      if (file.path === 'settings.json' || file.path === 'mcp.json' || (bridge && file.path === 'models.json')) continue;
      const at = join(stage, file.path);
      const parent = dirname(at);
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      for (let p = parent; p !== stage; p = dirname(p)) dirs.add(p);
      durableWrite(at, file.bytes);
    }
    if (bridge) {
      const models = modelsFile ? json(modelsFile.bytes) : { providers: {} };
      models.providers[proxyId] = { ...models.providers[proxyId], apiKey: '$PI_PROFILE_SYNC_RESERVED_CLIPROXYAPI_KEY' };
      durableWrite(join(stage, 'models.json'), data(models));
    }
    const mcpPath = join(agent, 'mcp.json');
    const mcpStat = fsType(mcpPath);
    if (mcpStat) check(mcpStat.isFile() && mcpStat.nlink === 1 && mcpStat.uid === process.getuid(), 'Invalid local MCP configuration path.');
    const mcpBytes = mcpStat && readRegular(mcpPath, MAX_FILE * 4);
    const localMcp = mcpBytes && json(mcpBytes);
    if (mcpStat) check(localMcp && typeof localMcp === 'object' && !Array.isArray(localMcp) &&
      (localMcp.mcpServers === undefined || (localMcp.mcpServers && typeof localMcp.mcpServers === 'object' && !Array.isArray(localMcp.mcpServers))),
    'Invalid local MCP configuration; fix it before replacing remote declarations.');
    const desiredMcp = withLocalMcp(composeRemoteMcp(profileMcp(next), credentials.mcp ?? {}), localMcp);
    if (desiredMcp) {
      // `toolExposure` patterns have first-match priority; object order matters.
      const bytes = JSON.stringify(desiredMcp) === JSON.stringify(localMcp) ? mcpBytes : data(desiredMcp);
      check(bytes.length <= MAX_FILE * 4, 'Effective MCP configuration is too large.');
      durableWrite(join(stage, 'mcp.json'), bytes);
    }
    const configured = files.find(f => f.path === 'settings.json');
    const settings = configured ? json(configured.bytes) : {};
    // Pi records the changelog it has shown at startup. This is local UI
    // bookkeeping, not a setting managed by the profile.
    const liveSettings = join(agent, 'settings.json');
    if (fsType(liveSettings)?.isFile()) {
      const local = json(readRegular(liveSettings, MAX_FILE * 4));
      if (typeof local?.lastChangelogVersion === 'string' && local.lastChangelogVersion.length <= 128)
        settings.lastChangelogVersion = local.lastChangelogVersion;
    }
    // The server cannot replace or remove the installed bootstrap package.
    settings.packages = [bootstrapSource(agent, bootstrap), ...(settings.packages ?? [])];
    durableWrite(join(stage, 'settings.json'), data(settings));
    durableWrite(join(stage, 'auth.json'), data(credentials.accounts));
    for (const p of [...dirs].sort((a, b) => b.length - a.length)) syncDir(p);
    for (const name of MANAGED) {
      const at = join(agent, name);
      const candidate = join(stage, name);
      if (changed(at, candidate, name)) j.paths.push({ name, had: !!fsType(at), has: !!fsType(candidate) });
    }
    if (!j.paths.length) {
      publish(); committed = true;
      return { changed: false };
    }
    mkdirSync(backup, { mode: 0o700 });
    // A local, private inventory for manual recovery, including originally absent paths.
    durableWrite(join(backup, 'inventory.json'), data(j.paths));
    syncDir(backup);
    const journalTemp = join(root, `.journal-${target}`);
    durableWrite(journalTemp, data(j));
    renameSync(journalTemp, join(root, journalFile));
    journaled = true;
    syncDir(root);
    for (const { name, had, has } of j.paths) {
      const at = join(agent, name);
      const original = join(backup, name);
      if (had) {
        // For regular-file replacements, keep the previous inode locally while Pi sees an atomic rename.
        if (has && !DIRS.has(name)) linkSync(at, original);
        else renameSync(at, original);
        syncDir(backup);
      }
      if (has) renameSync(join(stage, name), at);
      syncDir(agent);
      syncDir(stage);
    }
    publish(target);
    committed = true;
    return { changed: true, backup: j.backup };
  } finally {
    try {
      if (journaled) finish(agent, root, j, committed || isCommitted());
      else rmSync(stage, { recursive: true, force: true });
    } finally { release(); }
  }
}