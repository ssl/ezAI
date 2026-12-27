import type { Module } from '../core/app.ts';
import { accountsModule } from './accounts.ts';
import { agentsModule } from './agents.ts';
import { browserModule } from './browser.ts';
import { computerModule } from './computer.ts';
import { auditModule, settingsModule, storeModule } from './core-modules.ts';
import { devicesModule } from './devices.ts';
import { filesModule } from './files.ts';
import { foldersModule } from './folders.ts';
import { imagesModule } from './images.ts';
import { masterModule } from './master.ts';
import { mcpModule } from './mcp.ts';
import { memoryModule } from './memory.ts';
import { modelsModule } from './models.ts';
import { profilesModule } from './profiles.ts';
import { promptsModule } from './prompts.ts';
import { routinesModule } from './routines.ts';
import { sessionsModule } from './sessions.ts';
import { skillsModule } from './skills.ts';
import { startupModule } from './startup.ts';
import { tailscaleModule } from './tailscale.ts';
import { tasksModule } from './tasks.ts';
import { themesModule } from './themes.ts';
import { updateModule } from './update.ts';
import { usageModule } from './usage.ts';
import { voiceModule } from './voice.ts';

/** Init order matters: core → profiles → sessions (uses profiles) → the rest. */
export const MODULES: Module[] = [
  storeModule,
  settingsModule,
  auditModule,
  devicesModule,
  profilesModule,
  accountsModule,
  memoryModule,
  mcpModule,
  skillsModule,
  promptsModule,
  browserModule,
  computerModule,
  sessionsModule,
  themesModule,
  filesModule,
  foldersModule,
  modelsModule,
  imagesModule,
  usageModule,
  tasksModule,
  routinesModule,
  agentsModule,
  updateModule,
  startupModule,
  tailscaleModule,
  voiceModule,
  masterModule,
];
