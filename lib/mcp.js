import { isIP } from 'node:net';
import { check, json, shape } from './protocol.js';

const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const safe = x => !['__proto__', 'constructor', 'prototype'].includes(x);
const rules = (x, fields) => object(x) && Object.entries(x).every(([k, v]) => Object.hasOwn(fields, k) && fields[k](v));
const map = (x, key, value, max = 256) => object(x) && Object.keys(x).length <= max &&
  Object.entries(x).every(([k, v]) => safe(k) && key(k) && value(v));
const text = (x, max = 4096) => typeof x === 'string' && x.length <= max && !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(x);
const oneLine = (x, max) => text(x, max) && !/[\r\n]/.test(x);
const yesNo = x => typeof x === 'boolean';
const name = x => /^[A-Za-z0-9_-]{1,128}$/.test(x);
const namespace = x => x.replace(/-/g, '_');
const unique = values => new Set(values).size === values.length;
const loopback = host => {
  const h = host.toLowerCase().replace(/\.$/, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '[::1]' || (isIP(h) === 4 && h.startsWith('127.')) || h === '0.0.0.0' || h === '[::]';
};
function parsed(value) {
  if (!oneLine(value, 4096) || /[\s\\]/.test(value)) return;
  try { const url = new URL(value); if (!url.username && !url.password && !value.includes('#')) return url; } catch { /* invalid */ }
}
const remoteUrl = value => {
  const u = parsed(value);
  return !!u && /^https:\/\//i.test(value) && u.protocol === 'https:' && !loopback(u.hostname) && !value.includes('?');
};
const callbackUrl = value => {
  const u = parsed(value);
  return !!u && u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) && !value.includes('?');
};
const mode = x => ['codemode', 'codemode-deferred', 'deferred', 'direct', 'hidden'].includes(x);
const port = x => Number.isInteger(x) && x >= 1 && x <= 65535;
const oauth = x => rules(x, {
  clientId: v => oneLine(v, 1024), clientName: v => oneLine(v, 1024) && v.trim() !== '',
  callbackPort: port, callbackUrl, scope: v => oneLine(v, 4096), clientRegistration: v => ['auto', 'dcr', 'cimd'].includes(v),
  authServerMetadataUrl: remoteUrl,
}) && (x.callbackUrl === undefined || x.callbackPort === undefined || !new URL(x.callbackUrl).port || Number(new URL(x.callbackUrl).port) === x.callbackPort) &&
  (x.clientRegistration !== 'cimd' || (x.clientId === undefined && x.clientName === undefined && (x.callbackUrl === undefined ||
    (['localhost', '127.0.0.1'].includes(new URL(x.callbackUrl).hostname) && new URL(x.callbackUrl).pathname === '/callback'))));
const remote = x => rules(x, {
  url: remoteUrl, type: v => ['http', 'streamable-http'].includes(v), enabled: yesNo, description: text,
  timeout: v => Number.isFinite(v) && v > 0 && v <= 2_147_483,
  exposure: mode, toolExposure: v => map(v, k => oneLine(k, 256) && k.length > 0, mode),
  oauth, auth: v => shape(v, ['provider']) && oneLine(v.provider, 128) && v.provider.trim() !== '',
}) && remoteUrl(x.url) && !(x.auth && x.oauth);
// Older schema-2 public releases could include HTTPS loopback as “remote”.
// Verify those signatures, but never issue new such declarations or apply them to nodes.
const legacyLocal = x => rules(x, { url: v => parsed(v)?.protocol === 'https:' && loopback(parsed(v).hostname) && !v.includes('?'),
  enabled: yesNo, description: text, type: v => ['http', 'streamable-http'].includes(v), timeout: v => Number.isInteger(v) && v > 0 && v <= 120 }) &&
  parsed(x.url)?.protocol === 'https:' && loopback(parsed(x.url).hostname);
export function validatePublicMcp(x, legacy = true) {
  return rules(x, { mcpServers: v => map(v, name, e => remote(e) || (legacy && legacyLocal(e))) &&
    unique(Object.keys(v).map(namespace)), autoEnableCodemode: yesNo });
}
const headerName = x => /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/.test(x) && safe(x.toLowerCase());
const credential = x => typeof x === 'string' && /^[\x20-\x7e]{1,16384}$/.test(x) && !x.trimStart().startsWith('!');
export function validatePrivateMcp(x) {
  check(map(x, name, r => rules(r, {
    headers: v => map(v, headerName, credential, 64) && unique(Object.keys(v).map(k => k.toLowerCase())),
    clientSecret: credential,
  }) && Object.keys(r).length > 0), 'Invalid private MCP connection settings.');
  return x;
}
export function profileMcp(profile) {
  const file = profile.files.find(f => f.path === 'mcp.json');
  return file && json(file.bytes);
}
export function composeRemoteMcp(config, secrets) {
  const servers = config?.mcpServers ?? {};
  for (const [id, secret] of Object.entries(secrets)) {
    check(Object.hasOwn(servers, id) && remoteUrl(servers[id].url), 'Private MCP entry has no matching remote server.');
    const server = servers[id];
    const authorization = Object.keys(secret.headers ?? {}).some(k => k.toLowerCase() === 'authorization');
    check(!authorization || !(server.auth || server.oauth), 'Static MCP Authorization conflicts with an OAuth or provider-auth declaration.');
    check(secret.clientSecret === undefined || (server.oauth?.clientId && server.oauth.clientRegistration !== 'cimd'),
      'A private MCP client secret requires a registered OAuth client ID.');
  }
  if (!config) return undefined;
  const result = structuredClone(config);
  if (result.mcpServers) result.mcpServers = Object.fromEntries(Object.entries(result.mcpServers).filter(([, entry]) => remoteUrl(entry.url)));
  for (const [id, secret] of Object.entries(secrets)) {
    const server = result.mcpServers[id];
    if (secret.headers) server.headers = secret.headers;
    if (secret.clientSecret) server.oauth.clientSecret = secret.clientSecret;
  }
  return result;
}

// Only literal node-local/stdio declarations are retained. Unknown/obsolete remote entries are replaced.
function local(entry) {
  if (!object(entry)) return false;
  if (typeof entry.command === 'string' && entry.url === undefined && [undefined, 'stdio'].includes(entry.type)) return true;
  try { return typeof entry.url === 'string' && loopback(new URL(entry.url).hostname); } catch { return false; }
}
export function withLocalMcp(desired, current) {
  const localEntries = Object.entries(current?.mcpServers ?? {}).filter(([, entry]) => local(entry));
  if (!desired && !localEntries.length) return undefined;
  const remoteNames = new Set(Object.keys(desired?.mcpServers ?? {}).map(namespace));
  check(!localEntries.some(([id]) => remoteNames.has(namespace(id))), 'A managed remote MCP name conflicts with a local MCP server; rename one first.');
  const result = { ...desired };
  if (localEntries.length) result.mcpServers = Object.fromEntries([...Object.entries(desired?.mcpServers ?? {}), ...localEntries]);
  return result;
}
export function activeMcpOnly(historic, current) {
  const before = historic.mcpConfig?.mcpServers ?? {};
  const after = current.mcpConfig?.mcpServers ?? {};
  if (!Object.entries(before).every(([id, server]) => !server.auth || (Object.hasOwn(after, id) &&
      after[id].auth?.provider === server.auth.provider && after[id].url === server.url))) return false;
  return Object.entries(historic.mcp).every(([id, secret]) => {
    if (!Object.hasOwn(current.mcp, id) || !Object.hasOwn(after, id)) return false;
    const active = current.mcp[id];
    if (before[id].url !== after[id].url || before[id].auth?.provider !== after[id].auth?.provider) return false;
    if (secret.clientSecret !== undefined) {
      const a = before[id].oauth; const b = after[id].oauth;
      if (secret.clientSecret !== active.clientSecret || a.clientId !== b?.clientId || a.authServerMetadataUrl !== b?.authServerMetadataUrl) return false;
    }
    const headers = new Map(Object.entries(active.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    return Object.entries(secret.headers ?? {}).every(([k, v]) => headers.get(k.toLowerCase()) === v);
  });
}
