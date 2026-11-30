import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync, rmdirSync } from 'node:fs';
import { request } from 'node:https';
import { dirname, isAbsolute, join } from 'node:path';
import { activeKeysOnly, ENDPOINT, HISTORY_ENDPOINT, PRIVATE_ENDPOINT, MAX_FILE, MAX_WIRE, ProfileError, check, json, keyPin, matchesRelease,
  originOf, publicKey, readRegular, readToken, releaseEndpoint, shape, sha, tokenValue, validVersion, verifyBundle, verifyCredentials, verifyHistory } from './protocol.js';
import { applyManaged, durableWrite, recoverManaged, syncDir } from './managed.js';

const STATE = 'state.json';
const timeout = 2500;
const hashPattern = /^[a-f0-9]{64}$/;
const nonce = () => randomBytes(8).toString('hex');
const privateName = 'private-envelope.json';
const pending = root => existsSync(join(root, 'managed-transaction.json'));
function privateDir(path) {
  const st = lstatSync(path);
  check(st.isDirectory() && st.uid === process.getuid() && (st.mode & 0o077) === 0, 'Profile storage directory must be private and not a symlink.');
}
function releaseRef(s) {
  return { version: s.version, hash: s.hash, snapshot: s.snapshot, credentialsHash: s.credentialsHash };
}
function validRef(s) {
  return s && validVersion(s.version) && typeof s.hash === 'string' && hashPattern.test(s.hash) &&
    typeof s.snapshot === 'string' && s.snapshot.length === 90 && new RegExp(`^snapshot-${s.hash}-[a-f0-9]{16}$`).test(s.snapshot);
}
function validPrivateHash(hash) { return typeof hash === 'string' && hashPattern.test(hash); }
function selected(s) { return s?.rollback ? { ...s, ...s.rollback } : s; }
function readState(root) {
  try { privateDir(root); } catch (e) { if (e.code === 'ENOENT') return undefined; throw e; }
  let raw;
  try { raw = readRegular(join(root, STATE), 4096, { secret: true }); } catch (e) { if (e.code === 'ENOENT') return undefined; throw e; }
  const s = json(raw);
  const baseline = ['origin', 'pin', 'version', 'hash', 'snapshot'];
  const secure = [...baseline, 'credentialsHash', 'transaction'];
  const rollback = shape(s, [...secure, 'rollback']) && (s.rollback === null ||
    (shape(s.rollback, ['version', 'hash', 'snapshot', 'credentialsHash']) && validRef(s.rollback) &&
      validPrivateHash(s.rollback.credentialsHash) && s.rollback.version < s.version));
  const managed = (rollback || shape(s, secure)) && validPrivateHash(s.credentialsHash) &&
    (s.transaction === null || (typeof s.transaction === 'string' && /^[a-f0-9]{16}$/.test(s.transaction)));
  check((managed || shape(s, baseline)) && s.origin === originOf(s.origin) && validRef(s), 'Invalid local profile metadata.');
  check(s.pin === keyPin(publicKey(s.pin)), 'Invalid local signing pin.');
  return s;
}
function readManaged(root, s) {
  const dir = join(root, s.snapshot);
  privateDir(dir);
  const key = publicKey(s.pin);
  const wire = readRegular(join(dir, 'bundle.json'), MAX_WIRE, { secret: true });
  const privateWire = readRegular(join(dir, privateName), MAX_WIRE, { secret: true });
  const next = verifyBundle(wire, key);
  const credentials = verifyCredentials(privateWire, key, next);
  check(s.hash === next.hash && s.version === next.version && s.credentialsHash === credentials.hash, 'Local release metadata mismatch.');
  return { key, wire, privateWire, next, credentials };
}
function loadSnapshot(root, s) {
  if (!s) return undefined;
  const dir = join(root, s.snapshot);
  privateDir(dir);
  const key = publicKey(s.pin);
  const profile = verifyBundle(readRegular(join(dir, 'bundle.json'), MAX_WIRE, { secret: true }), key);
  check(profile.hash === s.hash && profile.version === s.version && profile.managed === !!s.credentialsHash, 'Local profile version or hash mismatch.');
  const resources = { skillPaths: [], promptPaths: [], themePaths: [] };
  if (profile.managed) {
    const privatePart = verifyCredentials(readRegular(join(dir, privateName), MAX_WIRE, { secret: true }), key, profile);
    check(privatePart.hash === s.credentialsHash, 'Local private credential hash mismatch.');
    return { version: s.version, id: s.snapshot, resources, managed: true };
  }
  for (const entry of profile.files) {
    const pieces = entry.path.split('/');
    privateDir(join(dir, pieces[0]));
    if (pieces.length === 3) privateDir(join(dir, pieces[0], pieces[1]));
    const path = join(dir, ...pieces);
    check(sha(readRegular(path, MAX_FILE, { secret: true })) === sha(entry.bytes), 'Local resource hash mismatch.');
    resources[pieces[0] === 'skills' ? 'skillPaths' : pieces[0] === 'themes' ? 'themePaths' : 'promptPaths'].push(path);
  }
  return { version: s.version, id: s.snapshot, resources };
}
function trySnapshot(root, s) {
  try { return loadSnapshot(root, s); } catch { return undefined; }
}
function profileToken(env) {
  if (env.PI_PROFILE_TOKEN_FILE !== undefined) {
    check(isAbsolute(env.PI_PROFILE_TOKEN_FILE), 'PI_PROFILE_TOKEN_FILE must be an absolute path.');
    return readToken(env.PI_PROFILE_TOKEN_FILE);
  }
  return tokenValue(env.PI_PROFILE_TOKEN);
}
function pinnedKey(env, state) {
  let key;
  if (env.PI_PROFILE_PUBLIC_KEY_FILE !== undefined) {
    check(isAbsolute(env.PI_PROFILE_PUBLIC_KEY_FILE), 'PI_PROFILE_PUBLIC_KEY_FILE must be an absolute path.');
    key = publicKey(readRegular(env.PI_PROFILE_PUBLIC_KEY_FILE, 4096).toString('utf8').trim());
  } else if (env.PI_PROFILE_PUBLIC_KEY !== undefined) {
    key = publicKey(env.PI_PROFILE_PUBLIC_KEY.trim());
  }
  if (state) {
    check(!key || keyPin(key) === state.pin, 'Signing pin differs from the existing profile.');
    return key || publicKey(state.pin);
  }
  check(key, 'First connection requires a trusted Ed25519 public key.');
  return key;
}
function failures(error) {
  return error instanceof ProfileError ? error.message : 'Network or local I/O error.';
}
function fetchBundle(origin, token, endpoint, deadline) {
  return new Promise((resolve, reject) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), Math.max(1, deadline - performance.now()));
    const fail = err => { clearTimeout(timer); reject(err); };
    let req;
    try {
      req = request(origin + endpoint, {
        method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Accept-Encoding': 'identity' },
        rejectUnauthorized: true, agent: false, signal: ctl.signal,
      }, res => {
        res.on('error', fail);
        if (res.statusCode !== 200 || (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity')) {
          fail(new ProfileError(res.statusCode === 401 ? 'Bearer token rejected.' : res.statusCode === 410 ?
            'Archived API keys or MCP credentials are no longer active; publish the old configuration with current keys as a new release.' :
            `Unexpected profile response (HTTP ${res.statusCode}).`));
          res.destroy();
          return;
        }
        let n = 0;
        const chunks = [];
        res.on('data', chunk => {
          n += chunk.length;
          if (n > MAX_WIRE) {
            fail(new ProfileError('Profile response too large.'));
            res.destroy();
          } else chunks.push(chunk);
        });
        res.on('end', () => { clearTimeout(timer); resolve(Buffer.concat(chunks)); });
      });
      req.on('error', e => fail(ctl.signal.aborted ? new ProfileError('Profile request timed out.') : e));
      req.end();
    } catch (e) { fail(e); req?.destroy(); }
  });
}
function locked(root, fn) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  privateDir(root);
  const lock = join(root, 'update.lock');
  try { mkdirSync(lock, { mode: 0o700 }); } catch (e) {
    if (e.code === 'EEXIST') throw new ProfileError('Profile update lock is busy.');
    throw e;
  }
  try { return fn(); } finally { rmdirSync(lock); }
}
function pausedResult(root, state) {
  return { status: 'paused', active: trySnapshot(root, selected(state)) };
}
function stateWriter(root, state) {
  const temporary = join(root, `.state-${nonce()}`);
  let written = false;
  return {
    publish(transaction) {
      if (transaction) state.transaction = transaction;
      try {
        durableWrite(temporary, JSON.stringify(state));
        syncDir(root);
        renameSync(temporary, join(root, STATE));
        written = true;
        syncDir(root);
      } finally { if (!written) rmSync(temporary, { force: true }); }
    },
    written: () => written,
  };
}
function commit({ agentDir, root, origin, key, wire, next, privateWire, credentials, bootstrap, env, resume = false, expectedRollback }) {
  return locked(root, () => {
    const current = readState(root);
    if (pending(root)) recoverManaged(agentDir, root, current);
    const pin = keyPin(key);
    if (current?.rollback && !resume) return pausedResult(root, current);
    if (resume) check(current?.rollback?.snapshot === expectedRollback, 'Local rollback changed; retry the explicit sync.');
    if (current) {
      check(current.origin === origin && current.pin === pin, 'Profile origin or signing pin changed concurrently.');
      check(next.version >= current.version, 'Profile rollback refused.');
      check(!current.credentialsHash || next.managed, 'Cannot replace a managed profile with resource-only mode.');
      check(next.version !== current.version || (next.hash === current.hash && credentials?.hash === current.credentialsHash), 'Same profile version has different content.');
    }
    const existing = next.hash === current?.hash && trySnapshot(root, current);
    if (existing && !next.managed) return { status: 'unchanged', active: existing };
    const snapshot = existing ? current.snapshot : `snapshot-${next.hash}-${nonce()}`;
    const dir = join(root, snapshot);
    const state = { origin, pin, version: next.version, hash: next.hash, snapshot };
    if (next.managed) Object.assign(state, { credentialsHash: credentials.hash, transaction: current?.transaction ?? null, rollback: null });
    const writer = stateWriter(root, state);
    const publish = transaction => { if (!existing || transaction || resume) writer.publish(transaction); };
    if (!existing) mkdirSync(dir, { mode: 0o700 });
    try {
      if (!existing) {
        durableWrite(join(dir, 'bundle.json'), wire);
        if (next.managed) durableWrite(join(dir, privateName), privateWire);
        else {
          const dirs = new Set([dir]);
          for (const f of next.files) {
            const target = join(dir, f.path);
            const parent = dirname(target);
            mkdirSync(parent, { recursive: true, mode: 0o700 });
            dirs.add(dirname(parent));
            dirs.add(parent);
            durableWrite(target, f.bytes);
          }
          for (const p of [...dirs].sort((a, b) => b.length - a.length)) syncDir(p);
        }
        syncDir(dir);
      }
      const active = existing || loadSnapshot(root, state);
      let restart = false;
      if (next.managed) {
        restart = applyManaged({ agentDir, root, next, credentials, bootstrap, env, publish, isCommitted: writer.written }).changed;
        for (const old of [current?.credentialsHash && current, current?.rollback].filter(Boolean)) {
          if (old.snapshot !== snapshot) {
            rmSync(join(root, old.snapshot, privateName), { force: true });
          }
        }
      } else publish();
      return { status: resume ? 'resumed' : !existing || restart ? 'updated' : 'unchanged', from: selected(current)?.version, active, restart };
    } finally {
      if (!writer.written() && !existing) rmSync(dir, { recursive: true, force: true });
    }
  });
}
export const profileRoot = agentDir => join(agentDir, 'profile-sync');
export function localProfile(agentDir) {
  const root = profileRoot(agentDir);
  try { return pending(root) ? undefined : loadSnapshot(root, selected(readState(root))); } catch { return undefined; }
}
export function offline(env) { return /^(1|true|yes)$/i.test(env.PI_OFFLINE ?? ''); }
export function recoverProfile(agentDir) {
  const root = profileRoot(agentDir);
  if (!pending(root)) return false;
  locked(root, () => recoverManaged(agentDir, root, readState(root)));
  return true;
}
export async function downProfile({ agentDir, bootstrap, env = process.env, steps }) {
  const root = profileRoot(agentDir);
  check(Number.isSafeInteger(steps) && steps > 0, 'Expected a positive number of releases.');
  check(env.PI_PROFILE_MANAGED === '1', 'Rollback requires PI_PROFILE_MANAGED=1.');
  check(!offline(env), 'Rollback requires HTTPS to confirm the archived keys are still active.');
  check(!pending(root), 'Recover the interrupted profile transaction before rollback.');
  const state = readState(root);
  check(state?.credentialsHash, 'No managed profile is installed.');
  const key = pinnedKey(env, state);
  const token = profileToken(env);
  const deadline = performance.now() + timeout;
  const get = path => fetchBundle(state.origin, token, path, deadline);
  const [historyWire, latestWire] = await Promise.all([get(HISTORY_ENDPOINT), get(ENDPOINT)]);
  const history = verifyHistory(historyWire, key);
  const latest = verifyBundle(latestWire, key);
  check(matchesRelease(history.at(-1), latest), 'Signed history does not match the active server release.');
  const floor = readManaged(root, state);
  check(history.some(r => matchesRelease(r, floor.next, floor.credentials)), 'Signed history does not contain the locally accepted release floor.');
  const anchor = selected(state);
  const applied = state.rollback ? readManaged(root, anchor) : floor;
  const index = history.findIndex(r => matchesRelease(r, applied.next, applied.credentials));
  check(index >= steps, 'Not enough verified previous releases in signed history.');
  const entry = history[index - steps];
  const [publicWire, privateWire, latestPrivateWire] = await Promise.all([
    get(releaseEndpoint(entry.version, 'profile')), get(releaseEndpoint(entry.version, 'credentials')), get(PRIVATE_ENDPOINT),
  ]);
  const next = verifyBundle(publicWire, key);
  const credentials = verifyCredentials(privateWire, key, next);
  const latestCredentials = verifyCredentials(latestPrivateWire, key, latest);
  check(matchesRelease(entry, next, credentials) && matchesRelease(history.at(-1), latest, latestCredentials),
    'Release pair does not match signed history.');
  check(activeKeysOnly(credentials, latestCredentials), 'Archived API keys or MCP credentials are no longer active.');

  return locked(root, () => {
    check(!pending(root) && JSON.stringify(readState(root)) === JSON.stringify(state), 'Local profile changed; retry rollback.');
    const snapshot = `snapshot-${next.hash}-${nonce()}`;
    const dir = join(root, snapshot);
    const rolled = { ...state, rollback: releaseRef({ version: next.version, hash: next.hash, snapshot, credentialsHash: credentials.hash }) };
    const writer = stateWriter(root, rolled);
    mkdirSync(dir, { mode: 0o700 });
    try {
      durableWrite(join(dir, 'bundle.json'), publicWire);
      durableWrite(join(dir, privateName), privateWire);
      syncDir(dir);
      const active = loadSnapshot(root, selected(rolled));
      const { changed } = applyManaged({ agentDir, root, next, credentials, bootstrap, env, publish: writer.publish, isCommitted: writer.written });
      if (state.rollback) rmSync(join(root, state.rollback.snapshot, privateName), { force: true });
      return { status: 'rolled-back', from: anchor.version, active, restart: changed };
    } finally { if (!writer.written()) rmSync(dir, { recursive: true, force: true }); }
  });
}
function fallback(agentDir, bootstrap, env, reason, reapply, resume) {
  const root = profileRoot(agentDir);
  try { const state = readState(root); if (!resume && !pending(root) && state?.rollback) return pausedResult(root, state); } catch { /* ordinary failure */ }
  const active = localProfile(agentDir);
  const result = { status: 'failed', active, reason, paused: resume };
  if (!active?.managed || !reapply || env.PI_PROFILE_MANAGED !== '1') return result;
  try {
    const current = readState(root);
    const cached = readManaged(root, current);
    const enforced = commit({ agentDir, root, origin: current.origin, ...cached, bootstrap, env });
    return enforced.status === 'paused' ? enforced : { ...result, active: enforced.active, restart: enforced.restart };
  } catch { return { ...result, fallbackUnverifiedOnDisk: true }; }
}
export async function syncProfile({ agentDir, origin: requested, env = process.env, skipNetwork = false, bootstrap, explicit = false }) {
  const root = profileRoot(agentDir);
  let resume = false;
  try {
    recoverProfile(agentDir);
    const current = readState(root);
    resume = explicit && !!current?.rollback;
    if (current?.rollback && !resume) return pausedResult(root, current);
    if (!current && requested === undefined) return { status: 'unconfigured' };
    if (skipNetwork || offline(env)) return fallback(agentDir, bootstrap, env, 'Pi is offline.', requested === undefined && !resume, resume);
    const origin = requested === undefined ? current.origin : originOf(requested);
    check(!current || current.origin === origin, 'Refusing to change the configured origin with an existing profile.');
    const key = pinnedKey(env, current);
    const token = profileToken(env);
    const deadline = performance.now() + timeout;
    const wire = await fetchBundle(origin, token, ENDPOINT, deadline);
    const next = verifyBundle(wire, key);
    let privateWire, credentials;
    if (next.managed) {
      check(env.PI_PROFILE_MANAGED === '1', 'Managed profile replacement requires PI_PROFILE_MANAGED=1.');
      check(!current || next.version >= current.version, 'Profile rollback refused.');
      check(!current || next.version !== current.version || next.hash === current.hash, 'Same profile version has different content.');
      privateWire = await fetchBundle(origin, token, PRIVATE_ENDPOINT, deadline);
      credentials = verifyCredentials(privateWire, key, next);
    }
    return commit({ agentDir, root, origin, key, wire, next, privateWire, credentials, bootstrap, env, resume, expectedRollback: current?.rollback?.snapshot });
  } catch (error) {
    return fallback(agentDir, bootstrap, env, failures(error), requested === undefined && !resume, resume);
  }
}
