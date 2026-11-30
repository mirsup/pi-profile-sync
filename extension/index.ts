import { fileURLToPath } from 'node:url';
import { getAgentDir, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { localProfile, syncProfile } from '../lib/client.js';

// Module state can be re-created by Pi on reload, but the global survives it.
const guard = Symbol.for('pi-profile-sync/internal-reload/v1');
const flags = process.argv.slice(2);
const end = flags.indexOf('--');
const options = end === -1 ? flags : flags.slice(0, end);
const skipNetwork = options.includes('--offline');
const bootstrap = fileURLToPath(new URL('../', import.meta.url));
const withRestart = (result, text) => result.restart ? `${text}. Перезапустите Pi.` : text;

function message(result) {
  if (result.status === 'paused') return result.active ? `Синхронизация на паузе — локальный профиль v${result.active.version}` : 'Синхронизация профиля на паузе';
  if (result.status === 'resumed') return `Синхронизация возобновлена — профиль v${result.active.version}`;
  if (result.paused) return result.active ? `Обновление не удалось — профиль v${result.active.version}, синхронизация на паузе` : 'Обновление не удалось — синхронизация на паузе';
  if (result.status === 'unchanged') return `Профиль проверен: v${result.active.version} — обновлений нет`;
  if (result.status === 'updated') return result.from === undefined ? `Профиль установлен: v${result.active.version}` :
    result.from === result.active.version ? `Локальный профиль восстановлен: v${result.active.version}` :
      `Профиль обновлён: v${result.from} → v${result.active.version}`;
  if (result.fallbackUnverifiedOnDisk) return 'Не удалось проверить обновления и применить сохранённый профиль';
  return result.active ? `Не удалось проверить обновления — используется локальный профиль v${result.active.version}` :
    'Не удалось проверить обновления — проверенного локального профиля нет';
}

export default function (pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  let active;
  let dismiss: ReturnType<typeof setTimeout> | undefined;
  pi.on('session_shutdown', () => { clearTimeout(dismiss); dismiss = undefined; });
  pi.on('session_start', async (event, ctx) => {
    const marker = globalThis[guard];
    const internal = event.reason === 'reload' && marker?.agentDir === agentDir;
    if (internal) delete globalThis[guard];
    if (internal || (event.reason !== 'startup' && event.reason !== 'reload')) {
      active = localProfile(agentDir);
      if (internal) show(ctx, marker.text, 'info');
      return;
    }
    const result = await syncProfile({ agentDir, skipNetwork, bootstrap });
    active = result.active;
    if (ctx.mode === 'tui' && result.status !== 'unconfigured') {
      show(ctx, withRestart(result, message(result)), result.status === 'failed' ? 'warning' : 'info');
    }
  });
  pi.on('resources_discover', () => {
    if (!active || process.env.PI_PROFILE_DISABLE_RESOURCES === '1') return {};
    const { skillPaths, promptPaths, themePaths } = active.resources;
    return {
      skillPaths: options.includes('-ns') || options.includes('--no-skills') ? [] : skillPaths,
      promptPaths: options.includes('-np') || options.includes('--no-prompt-templates') ? [] : promptPaths,
      themePaths: options.includes('--no-themes') ? [] : themePaths,
    };
  });

  function show(ctx, text, level) {
    // Pi replaces back-to-back chat notifications with its own “Reloaded…” status.
    // A single keyed widget remains visible briefly without duplicating it.
    if (ctx.mode === 'tui') {
      clearTimeout(dismiss);
      ctx.ui.setWidget('pi-profile-sync', [text]);
      dismiss = setTimeout(() => {
        dismiss = undefined;
        ctx.ui.setWidget('pi-profile-sync', undefined);
      }, 5000);
      dismiss.unref();
    } else if (ctx.hasUI) ctx.ui.notify(text, level);
    else console.error(text); // Keep Pi's JSON protocol stream clean.
  }
  async function run(origin, ctx, explicit = false) {
    const result = await syncProfile({ agentDir, origin, skipNetwork, bootstrap, explicit });
    const text = result.status === 'unconfigured' ? 'Use /profile-connect https://host first.' : withRestart(result, message(result));
    if ((result.status === 'updated' || result.status === 'unchanged') && !result.active.managed && result.active.id !== active?.id && ctx.hasUI) {
      const marker = { agentDir, text };
      globalThis[guard] = marker;
      try { await ctx.reload(); } finally {
        // If Pi declined to reload (e.g. busy), keep the result visible and disarm the guard.
        if (globalThis[guard] === marker) {
          delete globalThis[guard];
          show(ctx, text, 'info');
        }
      }
      return;
    }
    show(ctx, text + (result.status === 'failed' ? ` (${result.reason})` : ''), result.status === 'failed' ? 'warning' : 'info');
  }
  pi.registerCommand('profile-connect', {
    description: 'Connect to a signed Pi profile (HTTPS origin only; token from environment)',
    handler: (args, ctx) => run(args.trim(), ctx),
  });
  pi.registerCommand('profile-sync', {
    description: 'Check the configured signed Pi profile now',
    handler: (args, ctx) => args.trim() ? ctx.ui.notify('Usage: /profile-sync', 'warning') : run(undefined, ctx, true),
  });
}
