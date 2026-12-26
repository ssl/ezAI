// Starting at login: the launchd plist (dry run) and the systemd unit (a fake systemctl), the startup ops, and opening the
// desktop app once per login.

import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { forgetDesktopOpened, openDesktopAtLogin, staleAppPids } from '../src/lib/desktop.ts';
import { PACKAGE_ROOT } from '../src/lib/package.ts';
import {
  LABEL,
  type Launchctl,
  launchdPlist,
  plistPath,
  refreshPlist,
  runningAs,
  setAtLogin,
  startupManager,
  startupState,
  unitPath,
} from '../src/lib/startup.ts';
import { connect, startTestDaemon, type TestClient, type TestDaemon, tempDir } from './helpers.ts';

const launchd = tempDir('launchd');
const systemd = tempDir('systemd');
const bin = tempDir('bin');
const log = join(bin, 'calls');
process.env.EZAI_LAUNCHD_DIR = launchd;
process.env.EZAI_LAUNCHD_DRYRUN = '1';
process.env.EZAI_SYSTEMD_DIR = systemd;
process.env.EZAI_FAKE_SYSTEMCTL_LOG = log;
process.env.EZAI_FAKE_SYSTEMCTL_STATE = join(bin, 'state');
process.env.PATH = `${bin}:${process.env.PATH}`;
writeFileSync(
  join(bin, 'systemctl'),
  `#!/bin/sh
echo "$*" >> "$EZAI_FAKE_SYSTEMCTL_LOG"
case "$*" in
  "--user enable ezai.service") echo enabled > "$EZAI_FAKE_SYSTEMCTL_STATE" ;;
  "--user disable ezai.service") echo disabled > "$EZAI_FAKE_SYSTEMCTL_STATE" ;;
  "--user is-enabled ezai.service")
    s=$(cat "$EZAI_FAKE_SYSTEMCTL_STATE" 2>/dev/null || echo disabled)
    echo "$s"
    [ "$s" = enabled ] ;;
esac
`,
);
chmodSync(join(bin, 'systemctl'), 0o755);
/** What launchctl was asked. */
const launchctlCalls: string[][] = [];
const launchctl: Launchctl = async (args) => {
  launchctlCalls.push(args);
  return '';
};
const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);

beforeEach(() => {
  writeFileSync(log, '');
  launchctlCalls.length = 0;
});

test('which manager, and whether this process runs under it', () => {
  assert.equal(startupManager('darwin'), 'launchd');
  assert.equal(startupManager('linux'), 'systemd');
  assert.equal(startupManager('win32'), null);
  assert.equal(runningAs({ XPC_SERVICE_NAME: LABEL }), 'launchd');
  assert.equal(runningAs({ XPC_SERVICE_NAME: 'application.com.apple.Terminal' }), null);
  assert.equal(runningAs({ EZAI_SERVICE: 'systemd' }), 'systemd');
  assert.equal(runningAs({}), null);
});

test('systemd: the unit runs the CLI from the package root, is enabled without starting, and disabled without --now', async () => {
  await setAtLogin(true, 'systemd', {});
  const unit = readFileSync(unitPath(), 'utf8');
  assert.equal(unitPath(), join(systemd, 'ezai.service'));
  assert.ok(unit.includes(`WorkingDirectory="${PACKAGE_ROOT}"`), unit);
  assert.match(unit, /^ExecStart="[^"]*node[^"]*" "[^"]*daemon\/src\/cli\.ts" "start"$/m);
  assert.match(unit, /^Environment="EZAI_SERVICE=systemd"$/m);
  assert.match(unit, /^Environment="PATH=[^"]*\/usr\/bin[^"]*"$/m);
  // a supervisor stopped for good exits 0 and stays down; one that wants its new code running exits RELAUNCH_EXIT
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^KillMode=process$/m);
  assert.match(unit, /\[Install\]\nWantedBy=default\.target\n$/);
  assert.deepEqual(calls(), ['--user daemon-reload', '--user enable ezai.service']);
  assert.deepEqual(await startupState('systemd', {}), { manager: 'systemd', atLogin: true, service: false });

  // running as that unit: only unregistered, the file stays for the running service and nothing is stopped
  writeFileSync(log, '');
  await setAtLogin(false, 'systemd', { EZAI_SERVICE: 'systemd' });
  assert.deepEqual(calls(), ['--user disable ezai.service']);
  assert.ok(existsSync(unitPath()));
  assert.deepEqual(await startupState('systemd', { EZAI_SERVICE: 'systemd' }), { manager: 'systemd', atLogin: false, service: true });

  await setAtLogin(true, 'systemd', { EZAI_SERVICE: 'systemd' });
  writeFileSync(log, '');
  await setAtLogin(false, 'systemd', {});
  assert.deepEqual(calls(), ['--user disable ezai.service', '--user daemon-reload']);
  assert.ok(!calls().some((c) => /--now|stop/.test(c)));
  assert.ok(!existsSync(unitPath()));
  assert.equal((await startupState('systemd', {})).atLogin, false);
});

test('launchd: the plist of an older ezAI gets the priority of an app; one edited by hand stays as it is', () => {
  const next = launchdPlist();
  const line = / {2}<key>ProcessType<\/key>\n {2}<string>Interactive<\/string>\n/;
  assert.match(next, line);
  const old = next.replace(line, '');
  writeFileSync(plistPath(), old);
  assert.equal(refreshPlist(), true);
  assert.equal(readFileSync(plistPath(), 'utf8'), next);
  assert.equal(refreshPlist(), false);
  const edited = old.replace('<integer>10</integer>', '<integer>30</integer>');
  writeFileSync(plistPath(), edited);
  assert.equal(refreshPlist(), false);
  assert.equal(readFileSync(plistPath(), 'utf8'), edited);
  rmSync(plistPath());
  assert.equal(refreshPlist(), false);
});

test('launchd: on writes the plist without loading it; off as the service removes it and leaves the job running', async () => {
  await setAtLogin(true, 'launchd', {}, launchctl);
  const plist = readFileSync(plistPath(), 'utf8');
  assert.equal(plistPath(), join(launchd, `${LABEL}.plist`));
  assert.match(plist, /daemon\/src\/cli\.ts<\/string>\s*<string>start<\/string>/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/);
  // the running ezAI is not this job: loading it now would start a second one
  assert.deepEqual(launchctlCalls, []);
  assert.deepEqual(await startupState('launchd', {}), { manager: 'launchd', atLogin: true, service: false });

  await setAtLogin(false, 'launchd', { XPC_SERVICE_NAME: LABEL }, launchctl);
  assert.ok(!existsSync(plistPath()));
  assert.deepEqual(launchctlCalls, []);

  await setAtLogin(true, 'launchd', {}, launchctl);
  await setAtLogin(false, 'launchd', {}, launchctl);
  assert.deepEqual(
    launchctlCalls.map((a) => a[0]),
    ['bootout'],
  );
  await assert.rejects(setAtLogin(true, null, {}), /not available/);
});

test("staleAppPids: only this user's copies of the app from before the current macOS session", () => {
  const app = '/u/.ezai/ezAI.app/Contents/MacOS/ezAI';
  const ps = (rows: string[]) => () => rows.join('\n');
  const login = '74745   501 Sun Dec 20 03:30:30 2026     /System/Library/CoreServices/loginwindow.app/Contents/MacOS/loginwindow console';
  const rows = [
    login,
    ` 1182   501 Wed Dec 16 02:57:11 2026     ${app} /p/desktop/main.cjs`,
    `85616   501 Sun Dec 20 16:19:00 2026     ${app} /p/desktop/main.cjs`,
    ` 1190   502 Wed Dec 16 02:57:11 2026     ${app} /p/desktop/main.cjs`,
    ` 1300   501 Wed Dec 16 02:57:11 2026     /Applications/Other.app/Contents/MacOS/Other`,
  ];
  assert.deepEqual(staleAppPids(app, 501, ps(rows)), [1182]);
  // without a session to compare with, nothing is taken for stale
  assert.deepEqual(staleAppPids(app, 501, ps(rows.slice(1))), []);
  assert.deepEqual(staleAppPids(app, 501, ps([login.replace('03:30:30', 'xx'), rows[1] ?? ''])), []);
});

test('openDesktopAtLogin: only at login and when wanted, once until the marker is forgotten or older than the boot', () => {
  const home = tempDir('desktop');
  let opened = 0;
  const launch = () => opened++;
  assert.equal(openDesktopAtLogin({ home, atLogin: false, openDesktop: true, launch }), false);
  assert.equal(openDesktopAtLogin({ home, atLogin: true, openDesktop: false, launch }), false);
  assert.equal(openDesktopAtLogin({ home, atLogin: true, openDesktop: true, launch }), true);
  assert.equal(openDesktopAtLogin({ home, atLogin: true, openDesktop: true, launch }), false);
  assert.equal(opened, 1);
  forgetDesktopOpened(home);
  assert.equal(openDesktopAtLogin({ home, atLogin: true, openDesktop: true, launch }), true);
  // a marker a power cut left behind
  assert.equal(openDesktopAtLogin({ home, atLogin: true, openDesktop: true, launch, bootTime: Date.now() + 1000 }), true);
  assert.equal(opened, 3);
});

let td: TestDaemon;
let c: TestClient;
before(async () => {
  td = await startTestDaemon();
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});

test('startup.get and startup.set: at login on this system, and openDesktop in the config', async () => {
  const manager = startupManager();
  const start = await c.request('startup.get');
  assert.deepEqual(start, { manager, atLogin: false, service: false, openDesktop: false });
  if (!manager) {
    assert.equal((await c.raw('startup.set', { atLogin: true })).error?.code, 'unavailable');
    return;
  }
  const on = await c.request('startup.set', { atLogin: true, openDesktop: true });
  assert.deepEqual(on, { manager, atLogin: true, service: false, openDesktop: true });
  assert.ok(existsSync(manager === 'launchd' ? plistPath() : unitPath()));
  assert.equal(JSON.parse(readFileSync(join(td.home, 'config.json'), 'utf8')).openDesktop, true);
  assert.deepEqual(await c.request('startup.get'), on);
  const off = await c.request('startup.set', { atLogin: false });
  assert.equal(off.atLogin, false);
  assert.equal(off.openDesktop, true);
  assert.ok(!existsSync(manager === 'launchd' ? plistPath() : unitPath()));
  assert.equal((await c.raw('startup.set', { atLogin: 'yes' })).error?.code, 'bad_request');
  assert.ok((await c.request('audit.list')).some((e) => e.op === 'startup.set' && e.summary === 'startup atLogin off'));
});
