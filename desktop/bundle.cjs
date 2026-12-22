// macOS takes the app name in the menu bar, Dock and Cmd-Tab from the app bundle, and a bare `electron main.cjs` is "Electron".
// So the first run makes a private copy of Electron.app with the ezAI name, icon and bundle id.
const { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, renameSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const { join } = require('node:path');
const { homedir } = require('node:os');

const NAME = 'ezAI';
const BUNDLE_ID = 'nl.ezai.desktop';

/**
 * The executable to start: the ezAI.app copy on macOS, the plain Electron binary elsewhere.
 * @param {string} root the repository root
 * @returns {string}
 */
function ensureBundle(root) {
  // outside Electron, requiring the package gives the path of its binary
  const electronBin = String(require(join(root, 'node_modules', 'electron')));
  if (process.platform !== 'darwin') return electronBin;
  const src = join(root, 'node_modules', 'electron', 'dist', 'Electron.app');
  if (!existsSync(src)) return electronBin;

  const home = process.env.EZAI_HOME || join(homedir(), '.ezai');
  const app = join(home, `${NAME}.app`);
  const stamp = `${app}.stamp`; // outside the bundle: a file inside would break the code signature
  const version = readFileSync(join(root, 'node_modules', 'electron', 'dist', 'version'), 'utf8').trim();
  const icon = join(root, 'desktop', 'assets', 'icon.icns'); // made by `npm run icons`
  const want = `${version}|${readFileSync(icon).length}|mic`;
  const exe = join(app, 'Contents', 'MacOS', NAME);
  if (existsSync(exe) && existsSync(stamp) && readFileSync(stamp, 'utf8') === want) return exe;

  // the home folder holds the token and the database, so it is created for the user alone
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const tmp = join(home, `${NAME}.app.new`);
  rmSync(tmp, { recursive: true, force: true });
  execFileSync('cp', ['-cR', src, tmp]); // -c: clone on APFS, so it costs no disk space

  const plist = join(tmp, 'Contents', 'Info.plist');
  /** @type {(key: string, value: string) => void} */
  const set = (key, value) => {
    try {
      execFileSync('/usr/libexec/PlistBuddy', ['-c', `Set :${key} ${value}`, plist]);
    } catch {
      execFileSync('/usr/libexec/PlistBuddy', ['-c', `Add :${key} string ${value}`, plist]);
    }
  };
  set('CFBundleName', NAME);
  set('CFBundleDisplayName', NAME);
  set('CFBundleIdentifier', BUNDLE_ID);
  set('CFBundleExecutable', NAME);
  set('CFBundleIconFile', `${NAME}.icns`);
  set('NSMicrophoneUsageDescription', '"ezAI turns what you say into text."');
  renameSync(join(tmp, 'Contents', 'MacOS', 'Electron'), join(tmp, 'Contents', 'MacOS', NAME));

  copyFileSync(icon, join(tmp, 'Contents', 'Resources', `${NAME}.icns`));

  execFileSync('codesign', ['--force', '--deep', '--sign', '-', tmp], { stdio: 'ignore' }); // the edited plist breaks the original signature
  // swap by rename: removing the old bundle in place could leave half a bundle behind when interrupted
  const old = join(home, `${NAME}.app.old`);
  rmSync(old, { recursive: true, force: true });
  if (existsSync(app)) renameSync(app, old);
  renameSync(tmp, app);
  rmSync(old, { recursive: true, force: true });
  writeFileSync(stamp, want);
  return exe;
}

module.exports = { ensureBundle };
