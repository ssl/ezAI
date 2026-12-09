// Settings › Startup: start ezAI at login (lib/startup.ts) and open the desktop app with it.
import type { StartupStatus } from '../../../protocol/index.ts';
import { S } from '../../../protocol/schema.ts';
import { type App, type Module, ProtoErr } from '../core/app.ts';
import { saveConfig } from '../core/config.ts';
import { errText } from '../lib/errors.ts';
import { defaultLaunchctl, setAtLogin, startupState } from '../lib/startup.ts';

export const startupModule: Module = {
  name: 'startup',
  init(app: App) {
    const status = async (): Promise<StartupStatus> => {
      const s = await startupState();
      return { ...s, openDesktop: app.config.openDesktop === true };
    };
    app.op('startup.get', { scope: 'admin', handler: status });
    app.op('startup.set', {
      scope: 'admin',
      params: S.obj({ atLogin: S.optBool(), openDesktop: S.optBool() }),
      audit: (p: { atLogin?: boolean; openDesktop?: boolean }) =>
        Object.entries(p)
          .map(([k, v]) => `startup ${k} ${v ? 'on' : 'off'}`)
          .join(', ') || 'startup',
      handler: async (p: { atLogin?: boolean; openDesktop?: boolean }) => {
        if (p.atLogin !== undefined) {
          try {
            await setAtLogin(p.atLogin, undefined, undefined, defaultLaunchctl());
          } catch (e) {
            throw new ProtoErr('unavailable', errText(e));
          }
        }
        if (p.openDesktop !== undefined) {
          app.config.openDesktop = p.openDesktop;
          saveConfig(app.config);
        }
        return status();
      },
    });
  },
};
