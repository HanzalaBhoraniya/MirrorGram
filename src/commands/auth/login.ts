import * as p from '@clack/prompts';
import type { Command } from 'commander';
import { getConfigString } from '../../core/config.ts';
import { initializeCoreStorage } from '../../core/db.ts';
import {
  CliCancelledError,
  CliExitError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { withSpinner } from '../../core/progress.ts';
import {
  cancelAccountAuth,
  startAccountAuth,
  verifyAccountAuth,
} from '../../core/telegram.ts';
import { maskPhone, normalizePhoneNumber } from '../../../server/paths.ts';

interface AuthLoginCmdOptions {
  apiId?: string;
  apiHash?: string;
  phone?: string;
}

export function registerAuthLoginCommand(authCmd: Command): void {
  authCmd
    .command('login')
    .description('Authenticate a Telegram account (phone OTP + optional 2FA) and save its StringSession')
    .option('--api-id <id>', 'Telegram API ID from my.telegram.org')
    .option('--api-hash <hash>', 'Telegram API Hash from my.telegram.org')
    .option('--phone <num>', 'Phone number in international format (e.g. +15551234567)')
    .action(async (cmdOpts: AuthLoginCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      let rawApiId = cmdOpts.apiId || getConfigString(globalOpts.config.values, 'api-id') || '';
      let rawApiHash = cmdOpts.apiHash || getConfigString(globalOpts.config.values, 'api-hash') || '';
      let rawPhone = cmdOpts.phone || getConfigString(globalOpts.config.values, 'phone') || '';

      if (!globalOpts.json && interactive) {
        p.intro(c.bgCyanBlack(' mirrorgram auth login '));
      }

      if (!rawApiId) {
        if (!interactive) {
          throw new CliExitError('Missing --api-id. Pass --api-id <id> or set api-id in mirrorgram.conf.', 2);
        }
        const res = await p.text({
          message: 'Telegram API ID (from my.telegram.org):',
          placeholder: '12345678',
          validate: (v) => (/^\d+$/.test(String(v || '').trim()) ? undefined : 'Enter a numeric API ID.'),
        });
        if (p.isCancel(res)) throw new CliCancelledError();
        rawApiId = String(res).trim();
      }

      const apiId = Number(rawApiId);
      if (!Number.isInteger(apiId) || apiId <= 0) {
        throw new CliExitError(`Invalid --api-id "${rawApiId}". Expected a positive integer.`, 2);
      }

      if (!rawApiHash) {
        if (!interactive) {
          throw new CliExitError('Missing --api-hash. Pass --api-hash <hash> or set api-hash in mirrorgram.conf.', 2);
        }
        const res = await p.password({
          message: 'Telegram API Hash:',
          validate: (v) => (String(v || '').trim().length >= 8 ? undefined : 'Enter a valid API Hash.'),
        });
        if (p.isCancel(res)) throw new CliCancelledError();
        rawApiHash = String(res).trim();
      }

      if (!rawPhone) {
        if (!interactive) {
          throw new CliExitError('Missing --phone. Pass --phone +15551234567 or run interactively.', 2);
        }
        const res = await p.text({
          message: 'Phone number (with country code):',
          placeholder: '+15551234567',
          validate: (v) => {
            const digits = String(v || '').replace(/\D/g, '');
            return digits.length >= 6 ? undefined : 'Enter a valid international phone number.';
          },
        });
        if (p.isCancel(res)) throw new CliCancelledError();
        rawPhone = String(res).trim();
      }

      const phone = normalizePhoneNumber(rawPhone);
      if (!phone || phone.replace(/\D/g, '').length < 6) {
        throw new CliExitError(`Invalid phone number "${rawPhone}".`, 2);
      }

      if (globalOpts.dryRun) {
        const preview = {
          dry_run: true,
          action: 'auth_login',
          phone_masked: maskPhone(phone),
          api_id: apiId,
          db_path: globalOpts.config.dbPath,
        };
        if (globalOpts.json) {
          emitJson(preview);
        } else {
          writeLog(
            globalOpts,
            'info',
            `[dry-run] Would request Telegram OTP for ${c.cyan(maskPhone(phone))} (API ID ${apiId}) and store encrypted StringSession in ${c.dim(globalOpts.config.dbPath)}.`
          );
        }
        return;
      }

      if (!interactive) {
        throw new CliExitError(
          'Interactive terminal is required to enter the Telegram OTP code (do not pass --yes/--json when logging in interactively).',
          2
        );
      }

      await initializeCoreStorage();

      let authId: string | null = null;
      try {
        const started = await withSpinner(
          `Sending Telegram verification code to ${maskPhone(phone)}...`,
          () =>
            startAccountAuth({
              phone,
              api_id: apiId,
              api_hash: rawApiHash,
            }),
          { json: globalOpts.json, color: globalOpts.color }
        );
        authId = started.authId;

        const codeInput = await p.text({
          message: 'Enter the verification code sent by Telegram:',
          placeholder: '12345',
          validate: (v) =>
            String(v || '').replace(/\s+/g, '').length >= 3
              ? undefined
              : 'Enter the numeric code from Telegram.',
        });
        if (p.isCancel(codeInput)) {
          await cancelAccountAuth(authId);
          authId = null;
          throw new CliCancelledError();
        }

        let result = await withSpinner(
          'Verifying login code with Telegram...',
          () =>
            verifyAccountAuth({
              authId: authId!,
              phoneCode: String(codeInput).trim(),
            }),
          { json: globalOpts.json, color: globalOpts.color }
        );

        if (result.needsPassword) {
          p.log.info('Two-step verification (2FA) password is required.');
          const pwdInput = await p.password({
            message: 'Enter your Telegram 2FA cloud password:',
            validate: (v) => (String(v || '').length > 0 ? undefined : 'Password cannot be empty.'),
          });
          if (p.isCancel(pwdInput)) {
            await cancelAccountAuth(authId);
            authId = null;
            throw new CliCancelledError();
          }
          result = await withSpinner(
            'Verifying 2FA password...',
            () =>
              verifyAccountAuth({
                authId: authId!,
                password2fa: String(pwdInput),
              }),
            { json: globalOpts.json, color: globalOpts.color }
          );
        }

        authId = null;

        const acc = result.account;
        if (globalOpts.json) {
          emitJson({
            ok: true,
            account: acc
              ? {
                  phone: acc.phone,
                  masked_phone: acc.masked_phone,
                  username: acc.username,
                  first_name: acc.first_name,
                  status: acc.account_status || 'active',
                  premium: Boolean(acc.premium),
                }
              : { phone, masked_phone: maskPhone(phone), status: 'active' },
          });
        } else {
          const label = acc
            ? [acc.first_name, acc.username ? `@${acc.username}` : '', acc.masked_phone]
                .filter(Boolean)
                .join(' · ')
            : maskPhone(phone);
          p.outro(`${c.green('Signed in:')} ${label}`);
        }
      } catch (err) {
        if (authId) {
          await cancelAccountAuth(authId).catch(() => {});
        }
        throw err;
      }
    });
}
