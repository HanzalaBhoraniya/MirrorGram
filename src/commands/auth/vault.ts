import * as p from '@clack/prompts';
import type { Command } from 'commander';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  CliCancelledError,
  CliExitError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  renderTable,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { getMasterKeyFromEnv } from '../../core/vault.ts';

interface AuthVaultCmdOptions {
  encrypt?: boolean;
  decrypt?: boolean;
  status?: boolean;
}

async function resolveVaultPassphrase(
  mode: 'encrypt' | 'decrypt',
  interactive: boolean
): Promise<string> {
  const fromEnv = getMasterKeyFromEnv();
  if (fromEnv) return fromEnv;

  if (!interactive) {
    throw new CliExitError(
      'Set MIRRORGRAM_MASTER_KEY in the environment when running `mirrorgram auth vault` non-interactively.',
      2
    );
  }

  const first = await p.password({
    message:
      mode === 'encrypt'
        ? 'Enter a master vault password to encrypt stored credentials:'
        : 'Enter your master vault password to unlock & decrypt credentials:',
    validate: (val) => {
      if (!val || val.trim().length < 4) {
        return 'Password must be at least 4 characters.';
      }
      return undefined;
    },
  });
  if (p.isCancel(first)) {
    throw new CliCancelledError('Vault operation cancelled.');
  }

  const pass = String(first);
  if (mode === 'encrypt') {
    const confirm = await p.password({
      message: 'Confirm master vault password:',
    });
    if (p.isCancel(confirm)) {
      throw new CliCancelledError('Vault operation cancelled.');
    }
    if (String(confirm) !== pass) {
      throw new CliExitError('Passwords did not match. Vault encryption aborted.', 2);
    }
  }

  return pass;
}

export function registerAuthVaultCommand(authCmd: Command): void {
  authCmd
    .command('vault')
    .description('Encrypt or decrypt stored api_hash & StringSession credentials with AES-256-GCM (enc:v1:)')
    .option('--encrypt', 'Encrypt all account credentials at rest using MIRRORGRAM_MASTER_KEY or a password')
    .option('--decrypt', 'Decrypt enc:v1: vault credentials back to standard local storage')
    .option('--status', 'Inspect vault encryption status across saved accounts (default)')
    .action(async (cmdOpts: AuthVaultCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      const modes = [
        cmdOpts.encrypt ? 'encrypt' : null,
        cmdOpts.decrypt ? 'decrypt' : null,
        cmdOpts.status ? 'status' : null,
      ].filter((m): m is 'encrypt' | 'decrypt' | 'status' => m !== null);

      if (modes.length > 1) {
        throw new CliExitError(
          'Specify only one of `--encrypt`, `--decrypt`, or `--status`.',
          2
        );
      }

      const mode = modes[0] || 'status';
      await initializeCoreStorage();

      if (mode === 'status') {
        const status = db.getVaultStatus();
        const payload = {
          ok: true,
          mode: 'status',
          master_key_env_set: Boolean(getMasterKeyFromEnv()),
          ...status,
        };

        if (globalOpts.json) {
          emitJson(payload);
          return;
        }

        const rows: string[][] = [
          ['Total Accounts', String(status.total_accounts)],
          [
            'Vault Encrypted (enc:v1:)',
            status.vault_encrypted > 0
              ? c.green(String(status.vault_encrypted))
              : c.dim('0'),
          ],
          ['Installation Key (mgenc:v1:)', String(status.keyfile_encrypted)],
          ['Plaintext Rows', String(status.plaintext)],
          [
            'MIRRORGRAM_MASTER_KEY Env',
            payload.master_key_env_set ? c.green('SET') : c.dim('not set'),
          ],
        ];
        process.stdout.write(`${renderTable(['Vault Metric', 'Value'], rows, c)}\n`);
        return;
      }

      const statusBefore = db.getVaultStatus();
      if (globalOpts.dryRun) {
        const affected =
          mode === 'encrypt'
            ? statusBefore.total_accounts - statusBefore.vault_encrypted
            : statusBefore.vault_encrypted;
        const payload = {
          ok: true,
          dry_run: true,
          mode,
          would_process: affected,
          status_before: statusBefore,
        };
        if (globalOpts.json) {
          emitJson(payload);
        } else {
          writeLog(
            globalOpts,
            'info',
            `[dry-run] Would ${mode} ${affected} account(s) in tele_manager.db.`
          );
        }
        return;
      }

      const passphrase = await resolveVaultPassphrase(mode, interactive);

      if (mode === 'encrypt') {
        const result = db.encryptAccountsWithVault(passphrase);
        const payload = {
          ok: true,
          mode: 'encrypt',
          encrypted_count: result.encrypted,
          already_encrypted: result.skipped,
          status: db.getVaultStatus(),
        };
        if (globalOpts.json) {
          emitJson(payload);
        } else {
          writeLog(
            globalOpts,
            'success',
            `Encrypted ${c.bold(String(result.encrypted))} account(s) with AES-256-GCM vault (enc:v1:). (${result.skipped} already vaulted)`
          );
          writeLog(
            globalOpts,
            'info',
            `Set ${c.cyan('MIRRORGRAM_MASTER_KEY')} when running commands against this vaulted database.`
          );
        }
        return;
      }

      const result = db.decryptAccountsFromVault(passphrase);
      const payload = {
        ok: true,
        mode: 'decrypt',
        decrypted_count: result.decrypted,
        already_unlocked: result.skipped,
        status: db.getVaultStatus(),
      };
      if (globalOpts.json) {
        emitJson(payload);
      } else {
        writeLog(
          globalOpts,
          'success',
          `Decrypted ${c.bold(String(result.decrypted))} vaulted account(s) back to local installation storage.`
        );
      }
    });
}
