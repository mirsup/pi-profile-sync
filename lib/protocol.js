import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { constants, openSync, closeSync, fstatSync, readSync } from 'node:fs';

import { isManagedExtra, validateCredentials, validateManagedFile } from './managed-schema.js';
import { activeMcpOnly, composeRemoteMcp, profileMcp, validatePrivateMcp, validatePublicMcp } from './mcp.js';

export const ENDPOINT = '/v1/profile';
export const PRIVATE_ENDPOINT = '/v1/credentials';
export const HISTORY_ENDPOINT = '/v1/history';
export const releaseEndpoint = (version, part) => `/v1/releases/${version}/${part}`;
export const MAX_WIRE = 2 * 1024 * 1024;
export const MAX_FILE = 128 * 1024;
const MAX_TOTAL = 768 * 1024;
const MAX_FILES = 128;
const domain = Buffer.from('pi-profile-sync/v1\0');
const privateDomain = Buffer.from('pi-profile-sync/credentials/v1\0');
const historyDomain = Buffer.from('pi-profile-sync/history/v1\0');
const slug = '[a-z0-9]+(?:-[a-z0-9]+)*';
const allowed = new RegExp(`^(?:prompts/${slug}\\.md|skills/${slug}/SKILL\\.md|themes/${slug}\\.json)$`);
const hex = /^[a-f0-9]{64}$/;
const text = new TextDecoder('utf-8', { fatal: true });

export class ProfileError extends Error {}
export function check(condition, message) {
  if (!condition) throw new ProfileError(message);
}
export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export function json(bytes) {
  try { return JSON.parse(text.decode(bytes)); } catch { throw new ProfileError('Invalid JSON or UTF-8.'); }
}
export function shape(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
export function resourcePath(path, managed = false) {
  if (managed && isManagedExtra(path)) return path;
  check(typeof path === 'string' && path.length <= 96 && allowed.test(path) && !/[^\x21-\x7e]/.test(path) &&
    !['prompts/profile-connect.md', 'prompts/profile-sync.md', 'themes/system.json', 'themes/dark.json', 'themes/light.json'].includes(path),
  'Resource path is outside the profile allowlist or is reserved.');
  return path;
}
export function originOf(value) {
  let url;
  try { url = new URL(value); } catch { throw new ProfileError('Expected an HTTPS origin (no path, query, fragments or credentials).'); }
  check(typeof value === 'string' && value === value.trim() && /^https:\/\/[^/@?#\\\s]+\/?$/i.test(value) && url.protocol === 'https:' &&
    !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash,
  'Expected an HTTPS origin (no path, query, fragments or credentials).');
  return url.origin;
}
export function b64(value) {
  check(typeof value === 'string', 'Invalid base64 encoding.');
  const bytes = Buffer.from(value, 'base64');
  check(bytes.toString('base64') === value, 'Invalid base64 encoding.');
  return bytes;
}
export function publicKey(value) {
  let key;
  try {
    key = value.startsWith('-----BEGIN PUBLIC KEY-----') ? createPublicKey(value) :
      createPublicKey({ key: b64(value), format: 'der', type: 'spki' });
  } catch { throw new ProfileError('Invalid Ed25519 public key.'); }
  check(key.asymmetricKeyType === 'ed25519', 'Expected an Ed25519 public key.');
  return key;
}
export const keyPin = key => key.export({ format: 'der', type: 'spki' }).toString('base64');
export const validVersion = n => Number.isSafeInteger(n) && n >= 1;

function validatePayload(value) {
  check(shape(value, ['schema', 'version', 'files']) && [1, 2].includes(value.schema) && validVersion(value.version) &&
    Array.isArray(value.files) && value.files.length <= MAX_FILES, 'Invalid profile schema or version.');
  const managed = value.schema === 2;
  let total = 0;
  let last = '';
  const files = value.files.map(f => {
    check(shape(f, ['path', 'sha256', 'content']), 'Invalid resource entry.');
    const path = resourcePath(f.path, managed);
    check(path > last, 'Profile paths must be unique and sorted.');
    last = path;
    const bytes = b64(f.content);
    total += bytes.length;
    check(bytes.length > 0 && bytes.length <= MAX_FILE && total <= MAX_TOTAL && sha(bytes) === f.sha256,
      'Resource hash or size check failed.');
    try { check(!text.decode(bytes).includes('\0'), 'Resource must be UTF-8 text.'); } catch { throw new ProfileError('Resource must be UTF-8 text.'); }
    if (path.startsWith('themes/')) {
      const theme = json(bytes);
      check(theme?.name === path.slice(7, -5) && theme.colors && typeof theme.colors === 'object' && !Array.isArray(theme.colors),
        'Theme name must match its filename and contain colors.');
    }
    if (managed) validateManagedFile(path, bytes);
    return { path, bytes };
  });
  return { version: value.version, files, managed };
}
function signPayload(payload, privatePem, context) {
  let key;
  try { key = createPrivateKey(privatePem); } catch { throw new ProfileError('Invalid Ed25519 private key.'); }
  check(key.asymmetricKeyType === 'ed25519', 'Expected an Ed25519 private key.');
  const raw = Buffer.from(JSON.stringify(payload));
  const wire = Buffer.from(JSON.stringify({ sha256: sha(raw), payload: raw.toString('base64'), signature: sign(null, Buffer.concat([context, raw]), key).toString('base64') }));
  check(wire.length <= MAX_WIRE, 'Profile envelope too large.');
  return wire;
}
export function encodeBundle(version, files, privatePem, managed = false) {
  const payload = { schema: managed ? 2 : 1, version, files: files.map(({ path, bytes }) => ({ path, sha256: sha(bytes), content: bytes.toString('base64') })) };
  const verified = validatePayload(payload);
  const mcp = profileMcp(verified);
  check(!mcp || validatePublicMcp(mcp, false), 'Only remote HTTPS MCP declarations can be published.');
  return signPayload(payload, privatePem, domain);
}
function verifyPayload(wire, key, context) {
  check(wire.length <= MAX_WIRE, 'Profile envelope too large.');
  const envelope = json(wire);
  check(shape(envelope, ['sha256', 'payload', 'signature']) && typeof envelope.sha256 === 'string' && hex.test(envelope.sha256), 'Invalid profile envelope.');
  const raw = b64(envelope.payload);
  check(sha(raw) === envelope.sha256, 'Profile hash mismatch.');
  const signature = b64(envelope.signature);
  check(signature.length === 64 && verify(null, Buffer.concat([context, raw]), key, signature), 'Profile signature mismatch.');
  return { data: json(raw), hash: envelope.sha256 };
}
export function verifyBundle(wire, key) {
  const { data, hash } = verifyPayload(wire, key, domain);
  return { ...validatePayload(data), hash };
}
export function encodeCredentials(profile, input, privatePem) {
  check(profile.managed && validVersion(profile.version) && hex.test(profile.hash), 'A managed profile is required.');
  const split = shape(input, ['schema', 'accounts', 'mcp']) && input.schema === 2;
  const accounts = validateCredentials(split ? input.accounts : input);
  const mcp = split ? validatePrivateMcp(input.mcp) : {};
  composeRemoteMcp(profileMcp(profile), mcp);
  return signPayload({ schema: split ? 2 : 1, version: profile.version, profileHash: profile.hash, accounts, ...(split ? { mcp } : {}) }, privatePem, privateDomain);
}
export function verifyCredentials(wire, key, profile) {
  const { data, hash } = verifyPayload(wire, key, privateDomain);
  const fields = ['schema', 'version', 'profileHash', 'accounts'];
  const legacy = shape(data, fields) && data.schema === 1;
  check((legacy || (shape(data, [...fields, 'mcp']) && data.schema === 2)) && profile.managed &&
    data.version === profile.version && data.profileHash === profile.hash, 'Private credentials do not match the managed release.');
  const accounts = validateCredentials(data.accounts);
  const mcp = legacy ? {} : validatePrivateMcp(data.mcp);
  const mcpConfig = profileMcp(profile);
  const remoteMcp = composeRemoteMcp(mcpConfig, mcp);
  return { hash, sealedHash: sha(wire), accounts, mcp, mcpConfig, remoteMcp };
}

function validateHistory(data) {
  check(shape(data, ['schema', 'releases']) && data.schema === 1 && Array.isArray(data.releases) &&
    data.releases.length > 0 && data.releases.length <= 4096, 'Invalid signed release history.');
  let version = 0;
  for (const entry of data.releases) {
    check(shape(entry, ['version', 'hash', 'credentialsHash']) && validVersion(entry.version) && entry.version > version &&
      [entry.hash, entry.credentialsHash].every(h => typeof h === 'string' && hex.test(h)), 'Invalid signed release history entry.');
    version = entry.version;
  }
  return data.releases;
}
export function encodeHistory(releases, pem) {
  const data = { schema: 1, releases };
  validateHistory(data);
  return signPayload(data, pem, historyDomain);
}
export function verifyHistory(wire, key) { return validateHistory(verifyPayload(wire, key, historyDomain).data); }
export const matchesRelease = (entry, profile, credentials) => !!entry && entry.version === profile.version && entry.hash === profile.hash &&
  (credentials === undefined || entry.credentialsHash === credentials.sealedHash);
export const activeKeysOnly = (historic, current) => Object.entries(historic.accounts).every(([id, record]) =>
  Object.hasOwn(current.accounts, id) && record.key === current.accounts[id].key) && activeMcpOnly(historic, current);

// Linux: reject symlinks, FIFOs, devices and oversized files without an unbounded read.
export function readRegular(path, limit, { secret = false, singleLink = false } = {}) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    check(s.isFile() && (!singleLink || s.nlink === 1), 'Expected a regular file.');
    check(!secret || (s.nlink === 1 && (s.mode & 0o077) === 0 && s.uid === process.getuid()),
      'Secret file must be owned by the process user and not accessible to group or others.');
    check(s.size <= limit, 'Input file too large.');
    const data = Buffer.alloc(Math.min(s.size + 1, limit + 1));
    let offset = 0;
    while (offset < data.length) {
      const n = readSync(fd, data, offset, data.length - offset, null);
      if (!n) break;
      offset += n;
    }
    check(offset === s.size, 'Input file changed during read.');
    return data.subarray(0, offset);
  } finally { closeSync(fd); }
}
export function tokenValue(token) {
  check(typeof token === 'string' && token.length >= 32 && token.length <= 512 &&
    /^[A-Za-z0-9._~+/-]+={0,2}$/.test(token) && !/[\r\n]/.test(token), 'Missing or invalid Bearer token (use at least 32 characters).');
  return token;
}
export function readToken(file) {
  return tokenValue(readRegular(file, 514, { secret: true }).toString('utf8').replace(/\r?\n$/, ''));
}
