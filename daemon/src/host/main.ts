// Entry of a session host process, started detached by the daemon, one per session.
import { defaultEngines } from '../sessions/engines.ts';
import { hostArgs, runHost } from './run-host.ts';

await runHost({ ...hostArgs(process.argv.slice(2)), engines: defaultEngines });
// engines may leave handles open that would keep the process alive; the exit code is the one runHost left (1 after a crash)
process.exit();
