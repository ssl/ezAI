import type { Command } from './cli.ts';

/** Each command lives in daemon/src/commands/<name>.ts and is loaded lazily. */
export async function registerCommands(commands: Record<string, Command>): Promise<void> {
  commands.profile = async (args) => (await import('./commands/profile.ts')).profileCommand(args);
  commands.doctor = async (args) => (await import('./commands/doctor.ts')).doctorCommand(args);
  commands.service = async (args) => (await import('./commands/service.ts')).serviceCommand(args);
  commands.stop = async () => (await import('./commands/stop.ts')).stopCommand();
}
