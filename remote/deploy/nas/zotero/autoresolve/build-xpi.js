#!/usr/bin/env node
// Build windose-autoresolve@ametyping.local.xpi (zero external dependencies):
//   node build-xpi.js [--out /path/to/windose-autoresolve.xpi]
// Gecko 140 (Zotero 10+) requires profile extensions to be registered once via Zotero's
// AddonManager (Tools -> Plugins -> Install Plugin From File, or Run JavaScript:
//   const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
//   const inst = await AddonManager.getInstallForFile(new FileUtils.File("/config/Downloads/windose-autoresolve.xpi"));
//   await inst.install();
// ) after which it persists in extensions.json across Zotero and container restarts.
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ADDON_ID = 'windose-autoresolve@huatan.org';

function crc32(buf) {
  let c;
  const table = [];
  for (let n = 0; n < 256; n++) {
    c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  let x = 0xffffffff;
  for (const b of buf) x = table[(x ^ b) & 0xff] ^ (x >>> 8);
  return (x ^ 0xffffffff) >>> 0;
}

function zipFiles(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, buf } of files) {
    const nameB = Buffer.from(name, 'utf8');
    const data = zlib.deflateRawSync(buf);
    const crc = crc32(buf);

    const dosTime = 0x0000;
    const dosDate = (47 << 9) | (1 << 5) | 2; // 2027-01-02 (valid MS-DOS date for Gecko nsIZipReader)

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(buf.length, 22);
    local.writeUInt16LE(nameB.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(buf.length, 24);
    central.writeUInt16LE(nameB.length, 28);
    central.writeUInt32LE(offset, 42);

    const localChunk = Buffer.concat([local, nameB, data]);
    locals.push(localChunk);
    centrals.push(Buffer.concat([central, nameB]));
    offset += localChunk.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

function buildXpiBuffer(srcDir = __dirname) {
  const manifest = fs.readFileSync(path.join(srcDir, 'manifest.json'));
  const bootstrap = fs.readFileSync(path.join(srcDir, 'bootstrap.js'));
  JSON.parse(manifest.toString('utf8'));
  return zipFiles([
    { name: 'manifest.json', buf: manifest },
    { name: 'bootstrap.js', buf: bootstrap },
  ]);
}

function ensureUserPrefs(profileDir) {
  const userJsPath = path.join(profileDir, 'user.js');
  const existing = fs.existsSync(userJsPath) ? fs.readFileSync(userJsPath, 'utf8') : '';
  const filtered = existing
    .split(/\r?\n/)
    .filter((l) => !/extensions\.(autoDisableScopes|startupScanScopes)"/.test(l) && l.trim() !== '')
    .join('\n');
  const block = [
    filtered,
    '// Enable sideloaded profile extensions (windose-autoresolve) automatically on startup',
    'user_pref("extensions.autoDisableScopes", 0);',
    'user_pref("extensions.startupScanScopes", 15);',
    '',
  ].filter(Boolean).join('\n');
  fs.writeFileSync(userJsPath, block, 'utf8');
  return userJsPath;
}

function installToProfile(profileDir, srcDir = __dirname) {
  const extDir = path.join(profileDir, 'extensions');
  fs.mkdirSync(extDir, { recursive: true });
  const xpiPath = path.join(extDir, `${ADDON_ID}.xpi`);
  fs.writeFileSync(xpiPath, buildXpiBuffer(srcDir));
  const userJsPath = ensureUserPrefs(profileDir);
  return { xpiPath, userJsPath };
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const opt = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : ''; };
  const out = opt('--out');
  const profile = opt('--install');
  if (profile) {
    const res = installToProfile(profile);
    console.log(`Installed ${res.xpiPath} and updated ${res.userJsPath}`);
  } else {
    const dest = out || path.join(__dirname, `${ADDON_ID}.xpi`);
    fs.writeFileSync(dest, buildXpiBuffer(__dirname));
    console.log(`Built ${dest}`);
  }
}

module.exports = { ADDON_ID, buildXpiBuffer, installToProfile, ensureUserPrefs };
