import * as p from '@clack/prompts';
import type { Command } from 'commander';
import {
  type AuthLoginMethod,
  type AuthLoginResult,
  type QrRenderUpdate,
  formatTelegramAuthError,
  importStringSession,
  loginWithQrCode,
  readSessionFromStdin,
  resolveTelegramApiCredentials,
  validateApiHashInput,
  validateApiIdInput,
} from '../../core/auth_fast_login.ts';
import { getConfigString } from '../../core/config.ts';
import { db, initializeCoreStorage } from '../../core/db.ts';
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
import {
  maskPhone,
  normalizePhoneNumber,
  registerActiveSecretForRedaction,
} from '../../../server/paths.ts';

interface AuthLoginCmdOptions {
  apiId?: string;
  apiHash?: string;
  newApi?: boolean;
  qr?: boolean;
  phone?: string;
  session?: string;
  sessionStdin?: boolean;
}

function clearTerminalBlock(lineCount: number): void {
  if (!process.stdout.isTTY || lineCount <= 0) return;
  try {
    process.stdout.write(`\x1b[${lineCount}A\x1b[J`);
  } catch {
    // Ignore terminals that do not support ANSI cursor erase
  }
}

function buildLoginJsonPayload(result: AuthLoginResult) {
  return {
    ok: true,
    accountId: result.accountId,
    displayName: result.displayName,
    username: result.username,
    isPremium: result.isPremium,
    method: result.method,
    account: {
      phone: result.phone,
      masked_phone: result.maskedPhone,
      telegram_user_id: result.telegramUserId,
      username: result.username,
      first_name: result.displayName,
      status: 'active',
      premium: result.isPremium,
      method: result.method,
    },
  };
}

function emitLoginSuccess(
  result: AuthLoginResult,
  opts: { json: boolean; color: boolean },
  interactive: boolean,
  savedNewApiCreds: boolean
): void {
  const c = createColorizer(opts.color && !opts.json);
  if (opts.json) {
    emitJson(buildLoginJsonPayload(result));
    return;
  }
  const methodTag =
    result.method === 'qr'
      ? 'QR'
      : result.method === 'session'
        ? 'StringSession'
        : 'Phone OTP';
  const label = [
    result.displayName,
    result.maskedPhone !== result.displayName ? result.maskedPhone : '',
    result.isPremium ? 'Premium' : '',
    methodTag,
  ]
    .filter(Boolean)
    .join(' · ');

  if (savedNewApiCreds) {
    writeLog(
      opts,
      'info',
      c.dim("Saved locally — you won't be asked again unless you pass --new-api.")
    );
  }
  if (interactive) {
    p.outro(`${c.green('Signed in:')} ${label}`);
  } else {
    writeLog(opts, 'success', `Signed in: ${label}`);
  }
}

function selectExplicitMethod(cmdOpts: AuthLoginCmdOptions): AuthLoginMethod | null {
  const selected: AuthLoginMethod[] = [];
  if (cmdOpts.qr) selected.push('qr');
  if (cmdOpts.phone) selected.push('phone');
  if (cmdOpts.sessionStdin || cmdOpts.session) selected.push('session');

  if (selected.length > 1) {
    throw new CliExitError(
      'Specify only one login method: `--qr`, `--phone`, `--session-stdin`, or `--session`.',
      2
    );
  }
  return selected[0] ?? null;
}

async function promptForNewApiCredentials(c: ReturnType<typeof createColorizer>): Promise<{
  apiId: number;
  apiHash: string;
}> {
  p.note(
    [
      `1. Open ${c.cyan('https://my.telegram.org')} and sign in with your phone`,
      `2. Click ${c.bold('API development tools')} to create an app (any name)`,
      `3. Paste your ${c.bold('App api_id')} (number) and ${c.bold('App api_hash')} (hex)`,
    ].join('\n'),
    'First-time Telegram API setup'
  );

  const idInput = await p.text({
    message: 'Telegram API ID:',
    placeholder: '12345678',
    validate: (v) =>
      validateApiIdInput(v) ? undefined : 'Enter a positive integer API ID from my.telegram.org.',
  });
  if (p.isCancel(idInput)) throw new CliCancelledError();
  const apiId = validateApiIdInput(String(idInput));
  if (!apiId) {
    throw new CliExitError('Invalid Telegram API ID. Expected a positive integer.', 2);
  }

  const hashInput = await p.password({
    message: 'Telegram API Hash:',
    validate: (v) =>
      validateApiHashInput(v)
        ? undefined
        : 'Enter a valid hexadecimal API Hash from my.telegram.org.',
  });
  if (p.isCancel(hashInput)) throw new CliCancelledError();
  const apiHash = validateApiHashInput(String(hashInput));
  if (!apiHash) {
    throw new CliExitError('Invalid Telegram API Hash. Expected a hexadecimal string.', 2);
  }
  registerActiveSecretForRedaction(apiHash);
  return { apiId, apiHash };
}

export function registerAuthLoginCommand(authCmd: Command): void {
  authCmd
    .command('login')
    .description('Authenticate a Telegram account via QR code, phone OTP, or StringSession import')
    .option('--qr', 'Log in fastest by scanning a terminal QR code from your Telegram app')
    .option('--phone <num>', 'Phone number in international format (e.g. +15551234567)')
    .option('--session-stdin', 'Import an existing Telegram StringSession from stdin')
    .option('--session <token>', 'Import an existing Telegram StringSession string')
    .option('--api-id <id>', 'Telegram API ID from my.telegram.org')
    .option('--api-hash <hash>', 'Telegram API Hash from my.telegram.org')
    .option('--new-api', 'Ignore saved API credentials and enter a new API ID & Hash')
    .action(async (cmdOpts: AuthLoginCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color && !globalOpts.json);
      const interactive = canPromptInteractively(globalOpts);

      if (!globalOpts.json && interactive) {
        p.intro(c.bgCyanBlack(' mirrorgram auth login '));
      }

      // Open storage early so saved API credentials and vault status are available
      await initializeCoreStorage();

      // 1. Resolve login method
      let method = selectExplicitMethod(cmdOpts);
      if (!method) {
        if (interactive) {
          const picked = await p.select({
            message: 'Choose how to sign in:',
            options: [
              {
                value: 'qr' as AuthLoginMethod,
                label: 'QR Code (fastest — scan from Telegram app)',
                hint: 'Recommended',
              },
              {
                value: 'phone' as AuthLoginMethod,
                label: 'Phone number + OTP',
              },
              {
                value: 'session' as AuthLoginMethod,
                label: 'Import StringSession',
              },
            ],
            initialValue: 'qr' as AuthLoginMethod,
          });
          if (p.isCancel(picked)) throw new CliCancelledError();
          method = picked as AuthLoginMethod;
        } else if (process.env.TG_SESSION && process.env.TG_SESSION.trim()) {
          method = 'session';
        } else if (getConfigString(globalOpts.config.values, 'phone')) {
          method = 'phone';
        } else {
          throw new CliExitError(
            'Non-interactive login requires `--phone <num>`, `--session-stdin`, or `TG_SESSION`. For QR code login, run interactively in a TTY terminal.',
            2
          );
        }
      }

      // Refuse --qr on --json or non-TTY unless --dry-run
      if (method === 'qr' && !globalOpts.dryRun && (globalOpts.json || !interactive)) {
        throw new CliExitError(
          'QR code login requires an interactive terminal (cannot run with `--json`, `--yes`, or non-TTY). Use `--phone` or `--session-stdin` instead.',
          2
        );
      }

      // 2. Resolve Telegram API credentials (flags -> env -> config -> saved DB -> prompt)
      let resolvedCreds = resolveTelegramApiCredentials({
        flagApiId: cmdOpts.apiId,
        flagApiHash: cmdOpts.apiHash,
        configValues: globalOpts.config.values,
        ignoreConfig: globalOpts.ignoreConfig,
        forceNewApi: Boolean(cmdOpts.newApi),
      });

      let enteredNewCreds = false;
      if (!resolvedCreds) {
        if (!interactive) {
          throw new CliExitError(
            'Missing Telegram API credentials. Pass `--api-id` and `--api-hash`, set `TG_API_ID`/`TG_API_HASH`, or configure `api_id`/`api_hash` in mirrorgram.conf.',
            2
          );
        }
        const entered = await promptForNewApiCredentials(c);
        resolvedCreds = { apiId: entered.apiId, apiHash: entered.apiHash, source: 'flags' };
        enteredNewCreds = true;
      } else if (resolvedCreds.source === 'saved' && !globalOpts.json) {
        writeLog(
          globalOpts,
          'info',
          c.dim('Using saved API credentials (pass --new-api to change).')
        );
      }

      const { apiId, apiHash } = resolvedCreds;
      registerActiveSecretForRedaction(apiHash);

      const maybePersistNewApiCreds = (): boolean => {
        if (!enteredNewCreds || globalOpts.dryRun) return false;
        db.saveTelegramApiCredentials(apiId, apiHash);
        return true;
      };

      // 3A. QR Code Login (raw MTProto)
      if (method === 'qr') {
        if (globalOpts.dryRun) {
          const preview = {
            ok: true,
            dry_run: true,
            action: 'auth_login',
            method: 'qr',
            api_id: apiId,
            api_source: resolvedCreds.source,
            db_path: globalOpts.config.dbPath,
          };
          if (globalOpts.json) {
            emitJson(preview);
          } else {
            writeLog(
              globalOpts,
              'info',
              `[dry-run] Would start raw MTProto QR login (API ID ${apiId}) and save encrypted StringSession in ${c.dim(globalOpts.config.dbPath)}.`
            );
          }
          return;
        }

        const abortController = new AbortController();
        let lastQrLines = 0;
        let countdownTimer: ReturnType<typeof setInterval> | null = null;
        let activeExpiresAt = 0;
        let activeCycle = 1;
        let activeMaxCycles = 6;

        const stopCountdown = () => {
          if (countdownTimer) {
            clearInterval(countdownTimer);
            countdownTimer = null;
          }
        };

        const renderCountdownLine = (secondsLeft: number, cycle: number, maxCycles: number) =>
          c.dim(
            `Expires in ${Math.max(0, secondsLeft)}s · cycle ${cycle}/${maxCycles} · Ctrl+C to cancel`
          );

        const onQrUpdate = (update: QrRenderUpdate) => {
          stopCountdown();
          if (lastQrLines > 0) {
            clearTerminalBlock(lastQrLines);
            lastQrLines = 0;
          }
          activeExpiresAt = update.expiresAtUnix;
          activeCycle = update.cycle;
          activeMaxCycles = update.maxCycles;

          const header = `${c.bold('Scan with Telegram:')} ${c.cyan('Telegram app → Settings → Devices → Link Desktop Device')}`;
          const footer = renderCountdownLine(update.secondsRemaining, activeCycle, activeMaxCycles);
          const block = `${header}\n\n${update.qr}\n\n${footer}\n`;
          process.stdout.write(block);
          lastQrLines = block.split('\n').length - 1;

          if (!globalOpts.noAnim && process.stdout.isTTY) {
            countdownTimer = setInterval(() => {
              const left = activeExpiresAt - Math.floor(Date.now() / 1000);
              if (left <= 0) {
                stopCountdown();
                return;
              }
              try {
                // Rewrite just the footer countdown line above the trailing newline
                process.stdout.write(
                  `\x1b[1A\r\x1b[2K${renderCountdownLine(left, activeCycle, activeMaxCycles)}\n`
                );
              } catch {
                stopCountdown();
              }
            }, 1000);
            countdownTimer.unref?.();
          }
        };

        const onClearQr = () => {
          stopCountdown();
          if (lastQrLines > 0) {
            clearTerminalBlock(lastQrLines);
            lastQrLines = 0;
          }
        };

        const onSigint = () => {
          stopCountdown();
          abortController.abort();
        };
        process.once('SIGINT', onSigint);

        try {
          const result = await loginWithQrCode({
            apiId,
            apiHash,
            signal: abortController.signal,
            onQrUpdate,
            onClearQr,
            onPasswordRequired: async (hint) => {
              onClearQr();
              p.log.info(
                hint
                  ? `Two-step verification (2FA) password is required (hint: ${c.dim(hint)}).`
                  : 'Two-step verification (2FA) password is required.'
              );
              const pwdInput = await p.password({
                message: 'Enter your Telegram 2FA cloud password:',
                validate: (v) => (String(v || '').length > 0 ? undefined : 'Password cannot be empty.'),
              });
              if (p.isCancel(pwdInput)) {
                throw new CliCancelledError('QR login cancelled.');
              }
              return String(pwdInput);
            },
          });

          const savedNew = maybePersistNewApiCreds();
          emitLoginSuccess(result, globalOpts, interactive, savedNew);
          return;
        } finally {
          stopCountdown();
          process.removeListener('SIGINT', onSigint);
        }
      }

      // 3B. StringSession Import
      if (method === 'session') {
        let rawSession = '';
        if (cmdOpts.sessionStdin) {
          rawSession = await readSessionFromStdin();
        } else if (cmdOpts.session) {
          rawSession = String(cmdOpts.session).trim();
        } else if (process.env.TG_SESSION && process.env.TG_SESSION.trim()) {
          rawSession = process.env.TG_SESSION.trim();
        } else if (interactive) {
          const pasted = await p.password({
            message: 'Paste your Telegram StringSession (hidden):',
            validate: (v) =>
              String(v || '').trim().length > 0 ? undefined : 'StringSession cannot be empty.',
          });
          if (p.isCancel(pasted)) throw new CliCancelledError();
          rawSession = String(pasted).trim();
        } else {
          throw new CliExitError(
            'Missing StringSession. Use `--session-stdin`, `--session <token>`, or set `TG_SESSION`.',
            2
          );
        }

        registerActiveSecretForRedaction(rawSession);

        if (globalOpts.dryRun) {
          await importStringSession({
            sessionString: rawSession,
            apiId,
            apiHash,
            dryRun: true,
          });
          const preview = {
            ok: true,
            dry_run: true,
            action: 'auth_login',
            method: 'session',
            valid_format: true,
            api_id: apiId,
            api_source: resolvedCreds.source,
            db_path: globalOpts.config.dbPath,
          };
          if (globalOpts.json) {
            emitJson(preview);
          } else {
            writeLog(
              globalOpts,
              'info',
              `[dry-run] StringSession format looks valid (API ID ${apiId}). Would verify via getMe() and store encrypted in ${c.dim(globalOpts.config.dbPath)}.`
            );
          }
          return;
        }

        const outcome = await withSpinner(
          'Verifying StringSession with Telegram...',
          () =>
            importStringSession({
              sessionString: rawSession,
              apiId,
              apiHash,
            }),
          { json: globalOpts.json, color: globalOpts.color }
        );

        if ('dryRun' in outcome) return;
        const savedNew = maybePersistNewApiCreds();
        emitLoginSuccess(outcome, globalOpts, interactive, savedNew);
        return;
      }

      // 3C. Phone Number + OTP + optional 2FA
      let rawPhone = cmdOpts.phone || getConfigString(globalOpts.config.values, 'phone') || '';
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
          ok: true,
          dry_run: true,
          action: 'auth_login',
          method: 'phone',
          phone_masked: maskPhone(phone),
          api_id: apiId,
          api_source: resolvedCreds.source,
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

      let authId: string | null = null;
      try {
        const started = await withSpinner(
          `Sending Telegram verification code to ${maskPhone(phone)}...`,
          () =>
            startAccountAuth({
              phone,
              api_id: apiId,
              api_hash: apiHash,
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
          registerActiveSecretForRedaction(String(pwdInput));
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

        const savedNew = maybePersistNewApiCreds();
        const acc = result.account;
        const loginResult: AuthLoginResult = {
          accountId: acc?.telegram_user_id || acc?.phone || phone,
          phone: acc?.phone || phone,
          maskedPhone: acc?.masked_phone || maskPhone(phone),
          telegramUserId: acc?.telegram_user_id || null,
          displayName: acc
            ? [acc.first_name, acc.username ? `@${acc.username}` : ''].filter(Boolean).join(' ') ||
              acc.masked_phone
            : maskPhone(phone),
          username: acc?.username || null,
          isPremium: Boolean(acc?.premium),
          method: 'phone',
        };
        emitLoginSuccess(loginResult, globalOpts, interactive, savedNew);
      } catch (err) {
        if (authId) {
          await cancelAccountAuth(authId).catch(() => {});
        }
        if (err instanceof CliCancelledError || err instanceof CliExitError) {
          throw err;
        }
        throw new CliExitError(formatTelegramAuthError(err), 1);
      }
    });
}
