#!/usr/bin/env node
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { downProfile, recoverProfile, syncProfile } from '../lib/client.js';
import { appendHistory, pack } from '../lib/pack.js';
import { ProfileError, check, publicKey, readRegular, readToken } from '../lib/protocol.js';
import { profileServer } from '../lib/server.js';

const usage = `Usage:
  pi-profile-sync connect https://host
  pi-profile-sync sync
  pi-profile-sync down -N
  pi-profile-sync recover
  pi-profile-sync pack VERSION CURATED_DIR FILE_LIST_JSON SIGNING_KEY OUTPUT
  pi-profile-sync pack-managed VERSION CURATED_DIR FILE_LIST_JSON PRIVATE_INPUT SIGNING_KEY PUBLIC_OUTPUT PRIVATE_OUTPUT
  pi-profile-sync history-append PREVIOUS_HISTORY_OR_- PUBLIC_BUNDLE PRIVATE_BUNDLE SIGNING_KEY OUTPUT
  pi-profile-sync serve PORT BUNDLE SIGNING_PUBLIC_KEY TOKEN_FILE [PRIVATE_BUNDLE [HISTORY ARCHIVE_DIR]]

Client honors PI_CODING_AGENT_DIR, PI_PROFILE_TOKEN[_FILE], PI_PROFILE_PUBLIC_KEY[_FILE], PI_PROFILE_MANAGED and PI_OFFLINE.`;

async function main([command, ...args]) {
  if (!command || command === '--help') return console.log(usage);
  const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
  const agentDir = resolve(dir.startsWith('~/') ? join(homedir(), dir.slice(2)) : dir);
  const bootstrap = fileURLToPath(new URL('../', import.meta.url));
  const restart = () => console.error('Managed files changed. Restart any Pi process using this agent directory.');
  if (command === 'down' && args.length === 1) {
    check(/^-[1-9][0-9]*$/.test(args[0]), 'Usage: pi-profile-sync down -N (for example -1 or -2).');
    const result = await downProfile({ agentDir, bootstrap, steps: Number(args[0].slice(1)) });
    console.log(`Profile rolled back: v${result.from} → v${result.active.version}. Sync paused; use pi-profile-sync sync to resume.`);
    if (result.restart) restart();
    return;
  }
  if (command === 'recover' && !args.length) {
    console.log(recoverProfile(agentDir) ? 'Interrupted managed transaction recovered.' : 'No interrupted managed transaction.');
    return;
  }
  if ((command === 'connect' && args.length === 1) || (command === 'sync' && !args.length)) {
    const result = await syncProfile({ agentDir, origin: args[0], bootstrap, explicit: command === 'sync' });
    if (result.status === 'paused') {
      console.log(`Profile sync paused${result.active ? ` at v${result.active.version}` : ''}; use pi-profile-sync sync to resume.`);
      return;
    }
    if (['updated', 'unchanged', 'resumed'].includes(result.status)) {
      console.log(result.status === 'resumed' ? `Profile sync resumed at v${result.active.version}.` : result.status === 'updated' ?
        `Profile installed: v${result.active.version}` : `Profile verified: v${result.active.version} (unchanged)`);
      if (result.restart) restart();
      return;
    }
    console.error(result.status === 'unconfigured' ? 'No profile configured; use connect.' :
      `Profile check failed: ${result.reason}${result.fallbackUnverifiedOnDisk ? ' Could not reapply the cached managed files.' : result.active ? ` Keeping verified local v${result.active.version}.` : ''}${result.paused ? ' Profile sync remains paused.' : ''}`);
    if (result.restart) restart();
    process.exitCode = 1;
    return;
  }
  if (command === 'pack' && args.length === 5) {
    const [version, root, listFile, keyFile, outFile] = args;
    check(/^[1-9][0-9]*$/.test(version), 'Version must be a positive integer.');
    return pack({ version: Number(version), root, listFile, keyFile, outFile });
  }
  if (command === 'pack-managed' && args.length === 7) {
    const [version, root, listFile, privateInput, keyFile, outFile, privateOut] = args;
    check(/^[1-9][0-9]*$/.test(version), 'Version must be a positive integer.');
    return pack({ version: Number(version), root, listFile, keyFile, outFile, privateInput, privateOut });
  }
  if (command === 'history-append' && args.length === 5) {
    const [previous, profileFile, privateFile, keyFile, output] = args;
    return appendHistory({ previous, profileFile, privateFile, keyFile, output });
  }
  if (command === 'serve' && [4, 5, 7].includes(args.length)) {
    const [portText, bundleFile, keyFile, tokenFile, privateFile, historyFile, archiveDir] = args;
    const port = Number(portText);
    check(/^[0-9]+$/.test(portText) && port >= 1 && port <= 65535, 'Invalid listen port.');
    const key = publicKey(readRegular(keyFile, 4096).toString('utf8').trim());
    readToken(tokenFile);
    const server = profileServer({ tokenFile, bundleFile, privateFile, historyFile, archiveDir, key });
    server.on('error', () => { console.error('Could not listen on loopback.'); process.exitCode = 1; });
    return server.listen(port, '127.0.0.1', () => console.log(`Pi profile backend listening on 127.0.0.1:${port}`));
  }
  console.error(usage);
  process.exitCode = 2;
}

try { await main(process.argv.slice(2)); } catch (e) {
  console.error(e instanceof ProfileError ? e.message : 'Profile command failed (local I/O error).');
  process.exitCode = 1;
}
