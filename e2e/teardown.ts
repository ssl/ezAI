import { rmSync } from 'node:fs';
import { E2E_DIR } from './env.ts';

/** Removes what the run left in the temp folder. */
export default function teardown() {
  rmSync(E2E_DIR, { recursive: true, force: true });
}
