import { check, json, shape } from './protocol.js';

export const MANAGED = ['settings.json', 'keybindings.json', 'models.json', 'cliproxyapi.json', 'mcp.json',
  'SYSTEM.md', 'APPEND_SYSTEM.md', 'AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD',
  'extensions', 'skills', 'themes', 'prompts', 'auth.json'];
export const DIRS = new Set(['extensions', 'skills', 'themes', 'prompts']);
const globals = new Set(MANAGED.filter(x => !DIRS.has(x) && x !== 'auth.json'));
const slug = '[a-z0-9]+(?:[-_][a-z0-9]+)*';
const extension = new RegExp(`^extensions/(?:${slug}\\.(?:ts|js)|${slug}/${slug}\\.(?:ts|js))$`);
const skillSupport = new RegExp(`^skills/${slug}/(?:references/)?${slug}\\.md$`);
const providerId = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const obj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const safeKey = x => !['__proto__', 'constructor', 'prototype'].includes(x);
const printable = (x, n = 250) => typeof x === 'string' && x.length > 0 && x.length <= n && !/[\p{C}]/u.test(x);
const strings = (x, fn = printable) => Array.isArray(x) && x.length <= 128 && x.every(v => fn(v));
const ids = x => typeof x === 'string' && safeKey(x) && providerId.test(x) && x === x.trim();
const levels = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const isLevel = x => levels.has(x);
const exactKeys = (objValue, rules) => obj(objValue) && Object.entries(objValue).every(([k, v]) => Object.hasOwn(rules, k) && rules[k](v));
const map = (x, key, value) => obj(x) && Object.keys(x).length <= 256 && Object.entries(x).every(([k, v]) => safeKey(k) && key(k) && value(v));
const boolean = x => typeof x === 'boolean';
const tokens = x => Number.isSafeInteger(x) && x >= 0 && x <= 100_000_000;
const modelId = x => printable(x) && /^[a-zA-Z0-9][a-zA-Z0-9_./:+-]*$/.test(x);
const modelPattern = x => printable(x) && /^[a-zA-Z0-9_*?.][a-zA-Z0-9_./:+*?-]*$/.test(x);
const npmPinned = x => typeof x === 'string' && x.length <= 180 && /^npm:(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/.test(x) && !x.startsWith('npm:pi-profile-sync@');
const builtin = x => typeof x === 'string' && /^[-+]?builtin:(mcp|llama\.cpp|codemode|tool-search)$/.test(x);
const filter = x => printable(x, 180) && /^[!+-]?[a-zA-Z0-9_*?][a-zA-Z0-9_.*?\/-]*$/.test(x) && !x.split('/').includes('..');
const pkg = x => npmPinned(x) || (exactKeys(x, { source: npmPinned, extensions: v => strings(v, filter), skills: v => strings(v, filter),
  prompts: v => strings(v, filter), themes: v => strings(v, filter) }) && npmPinned(x.source));
const api = x => ['openai-completions', 'openai-responses', 'openai-codex-responses', 'anthropic-messages', 'google-generative-ai', 'mistral-conversations'].includes(x);
const url = x => {
  if (!printable(x) || !x.startsWith('https://') || /[?#\\\s]/.test(x)) return false;
  try { const u = new URL(x); return u.protocol === 'https:' && !u.username && !u.password && !!u.hostname && !/%/i.test(u.pathname); } catch { return false; }
};
const schema = expected => x => x === `https://pi.dev/schemas/${expected}.schema.json`;

const settings = {
  $schema: schema('settings'), defaultProvider: ids, defaultModel: modelId, defaultThinkingLevel: isLevel,
  modelThinkingLevels: x => map(x, k => modelId(k) && k.includes('/'), isLevel),
  enabledModels: x => strings(x, modelPattern), hideThinkingBlock: boolean, enableSkillCommands: boolean,
  theme: x => printable(x, 150) && /^[a-z0-9/-]+$/.test(x), quietStartup: x => boolean(x) || x === 'header',
  tuiMode: x => ['regular', 'fullscreen'].includes(x),
  defaultTools: x => strings(x, v => printable(v, 80) && /^[-+]?[a-zA-Z0-9_.*-]+$/.test(v)),
  steeringMode: x => ['all', 'one-at-a-time'].includes(x), followUpMode: x => ['all', 'one-at-a-time'].includes(x),
  doubleEscapeAction: x => ['tree', 'fork', 'none'].includes(x),
  transport: x => ['auto', 'sse', 'websocket', 'websocket-cached'].includes(x),
  thinkingBudgets: x => exactKeys(x, { minimal: tokens, low: tokens, medium: tokens, high: tokens }),
  packages: x => strings(x, pkg), extensions: x => strings(x, builtin),
  compaction: x => exactKeys(x, { enabled: boolean, reserveTokens: tokens, keepRecentTokens: tokens }),
  cacheWarming: x => ['off', 'streaming', 'idle'].includes(x),
};
const key = x => printable(x, 50) && /^(?:(?:ctrl|alt|shift|super)\+){0,4}(?:[a-z0-9`=\[\]\\;',./!@#$%^&*()_+|~{}:<>?-]|escape|esc|enter|return|tab|space|backspace|delete|insert|clear|home|end|pageUp|pageDown|up|down|left|right|f(?:[1-9]|1[0-2]))$/.test(x);
const cost = x => exactKeys(x, Object.fromEntries(['input','output','cacheRead','cacheWrite'].map(k => [k, v => typeof v === 'number' && v >= 0 && v <= 100000]))) &&
  ['input','output','cacheRead','cacheWrite'].every(k => Object.hasOwn(x, k));
const modelAttrs = {
  name: printable, reasoning: boolean, input: x => Array.isArray(x) && x.length > 0 && x.length <= 2 && x.every(v => ['text','image'].includes(v)),
  thinkingLevelMap: x => map(x, isLevel, v => v === null || printable(v, 50)),
  cost, contextWindow: x => tokens(x) && x > 0, maxTokens: x => tokens(x) && x > 0,
  compat: x => exactKeys(x, { supportsStore: boolean, supportsDeveloperRole: boolean, supportsReasoningEffort: boolean,
    supportsUsageInStreaming: boolean, supportsMidConvoSystemMessages: boolean, supportsMidConvoToolAdditions: boolean,
    supportsStrictMode: boolean, requiresToolResultName: boolean, requiresAssistantAfterToolResult: boolean,
    maxTokensField: v => ['max_completion_tokens','max_tokens'].includes(v) }),
};
const model = x => exactKeys(x, { ...modelAttrs, id: modelId, api, baseUrl: url }) && modelId(x.id);
const provider = x => exactKeys(x, { name: printable, baseUrl: url, api, authHeader: boolean, compat: modelAttrs.compat,
  models: v => Array.isArray(v) && v.length <= 128 && v.every(model) && new Set(v.map(m => m.id)).size === v.length,
  modelOverrides: v => map(v, modelId, r => exactKeys(r, modelAttrs)) });
const proxy = x => exactKeys(x, { baseUrl: url, providerId: ids, providerName: printable, fast: boolean, pause: boolean }) && url(x.baseUrl);
const mcp = x => exactKeys(x, { mcpServers: v => map(v, ids, r => exactKeys(r, { url, enabled: boolean, description: printable,
  type: s => ['http', 'streamable-http'].includes(s), timeout: n => Number.isInteger(n) && n > 0 && n <= 120 }) && url(r.url)) });

export function isManagedExtra(path) {
  return globals.has(path) || (typeof path === 'string' && path.length <= 96 && !/[^\x21-\x7e]/.test(path) && (extension.test(path) || skillSupport.test(path)));
}
export function validateManagedFile(path, bytes) {
  if (!globals.has(path) || !path.endsWith('.json')) return;
  const value = json(bytes);
  let valid;
  switch (path) {
    case 'settings.json': valid = exactKeys(value, settings); break;
    case 'keybindings.json': valid = map(value, k => k === '$schema' || /^(?:app|tui)(?:\.[a-zA-Z][a-zA-Z0-9]*)+$/.test(k),
      x => key(x) || strings(x, key) || schema('keybindings')(x)) && (!Object.hasOwn(value, '$schema') || schema('keybindings')(value.$schema)); break;
    case 'models.json': valid = exactKeys(value, { $schema: schema('models'), providers: x => map(x, ids, provider) }) && obj(value.providers); break;
    case 'cliproxyapi.json': valid = proxy(value); break;
    case 'mcp.json': valid = mcp(value); break;
  }
  check(valid, `Invalid or non-allowlisted managed ${path}.`);
}

export function validateCredentials(accounts) {
  check(map(accounts, ids, entry => shape(entry, ['type', 'key']) && entry.type === 'api_key' &&
    printable(entry.key, 4096) && /^[\x21-\x7e]+$/.test(entry.key) && !entry.key.startsWith('!') && !entry.key.includes('$')),
  'Private credentials must be literal Pi API-key records; OAuth, env and command credentials are not supported.');
  return accounts;
}
