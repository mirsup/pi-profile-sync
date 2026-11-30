import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { activeKeysOnly, check, ENDPOINT, HISTORY_ENDPOINT, matchesRelease, PRIVATE_ENDPOINT, MAX_WIRE, readRegular, readToken, validVersion, verifyBundle, verifyCredentials, verifyHistory } from './protocol.js';

const digest = value => createHash('sha256').update(value).digest();
export function profileServer({ tokenFile, bundleFile, privateFile, historyFile, archiveDir, key }) {
  return createServer({ maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 5000, keepAliveTimeout: 2000 }, (req, res) => {
    const reply = (status, headers = {}, body) => {
      res.writeHead(status, { 'Cache-Control': 'no-store, no-transform', 'X-Content-Type-Options': 'nosniff', ...headers });
      res.end(body);
    };
    const candidate = req.url?.match(/^\/v1\/releases\/([1-9]\d{0,15})\/(profile|credentials)$/);
    const archived = candidate && historyFile && archiveDir && privateFile && validVersion(Number(candidate[1]));
    const history = req.url === HISTORY_ENDPOINT && historyFile && archiveDir && privateFile;
    const isPrivate = req.url === PRIVATE_ENDPOINT && privateFile !== undefined;
    if (req.url !== ENDPOINT && !isPrivate && !history && !archived) return reply(404);
    if (req.method !== 'GET') return reply(405, { Allow: 'GET' });
    try {
      const expected = readToken(tokenFile);
      if (req.headersDistinct.authorization?.length !== 1 ||
        !timingSafeEqual(digest(req.headers.authorization), digest(`Bearer ${expected}`))) {
        return reply(401, { 'WWW-Authenticate': 'Bearer realm="pi-profile"' });
      }
      let wire = readRegular(bundleFile, MAX_WIRE, { singleLink: true });
      const profile = verifyBundle(wire, key);
      if (isPrivate || history || archived) {
        const privateWire = readRegular(privateFile, MAX_WIRE, { secret: true });
        const current = verifyCredentials(privateWire, key, profile);
        if (isPrivate) wire = privateWire;
        else {
          const historyWire = readRegular(historyFile, MAX_WIRE, { singleLink: true });
          const releases = verifyHistory(historyWire, key);
          check(matchesRelease(releases.at(-1), profile, current), 'History and active release are inconsistent.');
          if (history) wire = historyWire;
          else {
            const entry = releases.find(r => r.version === Number(candidate[1]));
            if (!entry) return reply(404);
            if (entry.version === profile.version) return candidate[2] === 'credentials' ?
              reply(200, { 'Content-Type': 'application/json', 'Content-Length': privateWire.length }, privateWire) :
              reply(200, { 'Content-Type': 'application/json', 'Content-Length': wire.length }, wire);
            const dir = join(archiveDir, `v${entry.version}`);
            check(lstatSync(dir).isDirectory(), 'Archive release must be a directory, not a symlink.');
            wire = readRegular(join(dir, 'profile.json'), MAX_WIRE, { singleLink: true });
            const historic = verifyBundle(wire, key);
            check(matchesRelease(entry, historic), 'Archive profile mismatch.');
            if (candidate[2] === 'credentials') {
              wire = readRegular(join(dir, 'private.json'), MAX_WIRE, { secret: true });
              const previous = verifyCredentials(wire, key, historic);
              check(matchesRelease(entry, historic, previous), 'Archive credentials mismatch.');
              if (!activeKeysOnly(previous.accounts, current.accounts)) return reply(410);
            }
          }
        }
      }
      return reply(200, { 'Content-Type': 'application/json', 'Content-Length': wire.length }, wire);
    } catch { return reply(503); }
  });
}
