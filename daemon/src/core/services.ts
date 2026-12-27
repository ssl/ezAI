// A module registers its service in init(); app.services.name may be absent, since tests start the daemon with a subset of modules.

import type { BrowserService } from '../modules/browser.ts';
import type { ComputerService } from '../modules/computer.ts';
import type { DevicesService } from '../modules/devices.ts';
import type { PreviewService } from '../modules/files.ts';
import type { ImagesService } from '../modules/images.ts';
import type { McpService } from '../modules/mcp.ts';
import type { MemoryService } from '../modules/memory.ts';
import type { ProfilesService } from '../modules/profiles.ts';
import type { RoutinesService } from '../modules/routines.ts';
import type { SessionsService } from '../modules/sessions.ts';
import type { SkillsService } from '../modules/skills.ts';
import type { TasksService } from '../modules/tasks.ts';
import type { UpdateService } from '../modules/update.ts';

export interface Services {
  profiles: ProfilesService;
  sessions: SessionsService;
  tasks: TasksService;
  routines: RoutinesService;
  browser: BrowserService;
  computer: ComputerService;
  images: ImagesService;
  preview: PreviewService;
  update: UpdateService;
  memory: MemoryService;
  mcp: McpService;
  skills: SkillsService;
  devices: DevicesService;
}
