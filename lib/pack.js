import { randomBytes } from 'node:crypto';
import { linkSync, lstatSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { check, encodeBundle, encodeCredentials, encodeHistory, json, MAX_FILE, MAX_WIRE, readRegular, resourcePath, validVersion, verifyBundle, verifyCredentials, verifyHistory } from './protocol.js';

export function pack({ version, root, listFile, keyFile, outFile, privateInput, privateOut }) {
  check(validVersion(version), 'Version must be a positive integer.');
  const files = json(readRegular(listFile, 16 * 1024));
  check(Array.isArray(files) && files.length <= 128, 'File list must be a JSON array of at most 128 paths.');
  check(lstatSync(root).isDirectory(), 'Curated root must be a directory, not a symlink.');
  root = realpathSync(root);
  const managed = privateInput !== undefined;
  check(!managed || (typeof privateOut === 'string' && resolve(outFile) !== resolve(privateOut) &&
    resolve(privateInput) !== resolve(privateOut) && resolve(privateInput) !== resolve(outFile)), 'Profile and private input/output paths must be distinct.');
  const entries = files.map(path => resourcePath(path, managed)).sort().map(path => {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      check(lstatSync(join(root, ...parts.slice(0, i))).isDirectory(), 'Curated path contains a symlink or non-directory.');
    }
    return { path, bytes: readRegular(join(root, ...parts), MAX_FILE, { singleLink: true }) };
  });
  const pem = readRegular(keyFile, 4096, { secret: true });
  const wire = encodeBundle(version, entries, pem, managed);
  if (managed) {
    const accounts = json(readRegular(privateInput, MAX_WIRE, { secret: true }));
    const signed = verifyBundle(wire, createPublicKey(createPrivateKey(pem)));
    writeAtomic(privateOut, encodeCredentials(signed, accounts, pem));
  }
  writeAtomic(outFile, wire);
}
export function appendHistory({ previous, profileFile, privateFile, keyFile, output }) {
  check([previous === '-' ? null : previous, profileFile, privateFile, keyFile].filter(Boolean).every(path => resolve(path) !== resolve(output)),
    'History output must not overwrite an input.');
  const pem = readRegular(keyFile, 4096, { secret: true });
  const key = createPublicKey(createPrivateKey(pem));
  const profile = verifyBundle(readRegular(profileFile, MAX_WIRE), key);
  const credentials = verifyCredentials(readRegular(privateFile, MAX_WIRE, { secret: true }), key, profile);
  const releases = previous === '-' ? [] : verifyHistory(readRegular(previous, MAX_WIRE), key);
  writeAtomic(output, encodeHistory([...releases, { version: profile.version, hash: profile.hash, credentialsHash: credentials.sealedHash }], pem), { exclusive: true });
}
function writeAtomic(outFile, wire, { exclusive = false } = {}) {
  const target = resolve(outFile);
  const temp = join(dirname(target), `.pi-profile-${randomBytes(12).toString('hex')}`);
  try {
    writeFileSync(temp, wire, { flag: 'wx', mode: 0o600 });
    if (exclusive) linkSync(temp, target);
    else renameSync(temp, target);
  } finally { rmSync(temp, { force: true }); }
}