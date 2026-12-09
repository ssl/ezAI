// A daemon in a process of its own, for the test that kills it without warning; it tells its parent where it listens.
import { silentLogger } from '../../src/core/app.ts';
import { defaultConfig, saveConfig } from '../../src/core/config.ts';
import { startDaemon } from '../../src/daemon.ts';
import { NO_OLLAMA_URL, TEST_HOST_ENTRY } from '../helpers.ts';
import { fakeGit } from './fake-git.ts';
import { fakeEngines } from './index.ts';

const home = process.env.EZAI_HOME ?? '';
const config = defaultConfig(0);
config.fileRoots = [home];
config.ollamaUrl = NO_OLLAMA_URL;
config.profiles.push({ id: 'a', label: 'A', type: 'claude', color: 1, secretRef: 'keychain:ezai/test1' });
saveConfig(config);
const d = await startDaemon({
  config,
  port: 0,
  logger: silentLogger,
  engines: fakeEngines(),
  update: { run: fakeGit().run, root: home },
  sessionHosts: { entry: TEST_HOST_ENTRY },
});
await d.app.secrets.set('keychain:ezai/test1', 'dummy');
process.send?.({ wsUrl: `ws://127.0.0.1:${d.http.port}/ws`, token: d.token });
