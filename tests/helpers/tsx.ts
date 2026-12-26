import {
  execFileSync,
  spawnSync,
  type ExecFileSyncOptionsWithStringEncoding,
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns,
} from 'node:child_process';
import path from 'node:path';

export const TSX_CLI_PATH = path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');

/**
 * Spawns tsx directly through the active Node.js executable instead of `.bin/tsx.cmd`,
 * avoiding Windows `EINVAL` errors when running without `shell: true`.
 */
export function spawnTsxSync(
  args: string[],
  options: SpawnSyncOptionsWithStringEncoding
): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [TSX_CLI_PATH, ...args], options);
}

/**
 * Executes tsx directly through the active Node.js executable instead of `.bin/tsx.cmd`.
 */
export function execTsxSync(
  args: string[],
  options: ExecFileSyncOptionsWithStringEncoding
): string {
  return execFileSync(process.execPath, [TSX_CLI_PATH, ...args], options);
}
