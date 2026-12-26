import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Api } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import {
  type MtprotoAuthClient,
  type PersistAccountInput,
  buildLoginTokenUri,
  encodeLoginTokenBase64Url,
  formatTelegramAuthError,
  importStringSession,
  loginWithQrCode,
  renderQrTerminal,
  resolveTelegramApiCredentials,
  toGramJsExceptIds,
} from '../src/core/auth_fast_login.ts';
import { execTsxSync, spawnTsxSync } from './helpers/tsx.ts';

const TEST_API_ID = 98765432;
const TEST_API_HASH = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const ALT_API_ID = 11223344;
const ALT_API_HASH = '0f1e2d3c4b5a69788796a5b4c3d2e1f0';

function makeValidTelethonSession(dcId = 2, byteFill = 0x42): string {
  const header = Buffer.alloc(7);
  header.writeUInt8(dcId, 0);
  header[1] = 149;
  header[2] = 154;
  header[3] = 167;
  header[4] = 51;
  header.writeUInt16BE(443, 5);
  const key = Buffer.alloc(256, byteFill);
  const packed = Buffer.concat([header, key]);
  return `1${packed.toString('base64').replace(/\+/g, '-').replace(/\//g, '_')}`;
}

function makeTempDir(prefix = 'mg-auth-fast-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsFiles(full));
    } else if (entry.isFile() && /\.(ts|tsx|mts)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

test('resolveTelegramApiCredentials enforces strict priority flags > env > config > saved and honors --new-api', () => {
  const saved = { apiId: 400001, apiHash: '44444444444444444444444444444444' };
  const cfg = {
    'api-id': '300001',
    'api-hash': '33333333333333333333333333333333',
  };
  const env = {
    TG_API_ID: '200001',
    TG_API_HASH: '22222222222222222222222222222222',
  };

  // 1. Flags win over everything
  const fromFlags = resolveTelegramApiCredentials({
    flagApiId: '100001',
    flagApiHash: '11111111111111111111111111111111',
    env,
    configValues: cfg,
    readSaved: () => saved,
  });
  assert.deepEqual(fromFlags, {
    apiId: 100001,
    apiHash: '11111111111111111111111111111111',
    source: 'flags',
  });

  // 2. Env wins over config & saved
  const fromEnv = resolveTelegramApiCredentials({
    env,
    configValues: cfg,
    readSaved: () => saved,
  });
  assert.equal(fromEnv?.source, 'env');
  assert.equal(fromEnv?.apiId, 200001);

  // 3. Config wins over saved (unless ignoreConfig)
  const fromConfig = resolveTelegramApiCredentials({
    env: {},
    configValues: cfg,
    readSaved: () => saved,
  });
  assert.equal(fromConfig?.source, 'config');
  assert.equal(fromConfig?.apiId, 300001);

  // 4. ignoreConfig skips config and falls back to saved
  const skippedConfig = resolveTelegramApiCredentials({
    env: {},
    configValues: cfg,
    ignoreConfig: true,
    readSaved: () => saved,
  });
  assert.equal(skippedConfig?.source, 'saved');
  assert.equal(skippedConfig?.apiId, 400001);

  // 5. --new-api skips saved credentials and returns null
  const forcedNew = resolveTelegramApiCredentials({
    env: {},
    configValues: {},
    forceNewApi: true,
    readSaved: () => saved,
  });
  assert.equal(forcedNew, null);

  // 6. Rejects incomplete or invalid credentials
  assert.throws(
    () => resolveTelegramApiCredentials({ flagApiId: '12345', env: {}, configValues: {} }),
    /Incomplete/
  );
  assert.throws(
    () =>
      resolveTelegramApiCredentials({
        flagApiId: '0',
        flagApiHash: TEST_API_HASH,
        env: {},
        configValues: {},
      }),
    /Invalid Telegram API ID/
  );
  assert.throws(
    () =>
      resolveTelegramApiCredentials({
        flagApiId: String(TEST_API_ID),
        flagApiHash: 'not-hex-value!!!',
        env: {},
        configValues: {},
      }),
    /Invalid Telegram API Hash/
  );
});

test('static guard: no hardcoded api_id/api_hash literals and no signInUserWithQrCode in src/ or server/', () => {
  const root = process.cwd();
  const files = [...listTsFiles(path.join(root, 'src')), ...listTsFiles(path.join(root, 'server'))];
  assert.ok(files.length > 10);

  const hardcodedApiIdRe = /\b(?:api_id|apiId)\s*[:=]\s*\d{5,}/;
  const hardcodedApiHashRe = /\b(?:api_hash|apiHash)\s*[:=]\s*['"][0-9a-fA-F]{24,64}['"]/;

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    const codeOnly = content
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    const rel = path.relative(root, file);
    assert.ok(!hardcodedApiIdRe.test(codeOnly), `Found hardcoded api_id literal in ${rel}`);
    assert.ok(!hardcodedApiHashRe.test(codeOnly), `Found hardcoded api_hash literal in ${rel}`);
    assert.ok(!/\.signInUserWithQrCode\s*\(/.test(codeOnly), `Must not call signInUserWithQrCode in ${rel}`);
  }
});

test('encodeLoginTokenBase64Url and renderQrTerminal produce valid unpadded base64url and Termux-safe QR output', () => {
  const rawToken = Buffer.from([
    0xfb, 0xff, 0xfe, 0x3e, 0x3f, 0x00, 0x01, 0x02,
    0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0x11, 0x22, 0x33,
    0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xab, 0xcd,
    0xef, 0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xde,
  ]);
  const encoded = encodeLoginTokenBase64Url(rawToken);
  assert.ok(!encoded.includes('+'), 'must not contain +');
  assert.ok(!encoded.includes('/'), 'must not contain /');
  assert.ok(!encoded.includes('='), 'must not contain padding =');
  assert.equal(Buffer.from(encoded, 'base64url').compare(rawToken), 0);

  const uri = buildLoginTokenUri(rawToken);
  assert.ok(uri.startsWith('tg://login?token='));
  assert.equal(uri, `tg://login?token=${encoded}`);

  const unicodeQr = renderQrTerminal(uri, { unicode: true, columns: 48 });
  const uLines = unicodeQr.split('\n');
  assert.ok(uLines.length > 10);
  const maxUnicodeWidth = Math.max(...uLines.map((l) => l.length));
  assert.ok(maxUnicodeWidth <= 48, `Unicode QR width ${maxUnicodeWidth} must fit 48-col Termux`);

  const asciiQr = renderQrTerminal(uri, { unicode: false, columns: 48 });
  assert.ok(!/[█▄▀]/.test(asciiQr), 'ASCII fallback must not contain Unicode block chars');
  assert.ok(!/\x1b\[/.test(asciiQr), 'ASCII fallback must not contain ANSI codes');
  assert.ok(asciiQr.includes('#'), 'ASCII fallback must render # modules');
  const maxAsciiWidth = Math.max(...asciiQr.split('\n').map((l) => l.length));
  assert.ok(maxAsciiWidth <= 48, `ASCII QR width ${maxAsciiWidth} must fit 48-col Termux`);
});

test('loginWithQrCode passes exceptIds, handles LoginToken + UpdateLoginToken + LoginTokenSuccess, and cleans up listener', async () => {
  const tokenBytes = Buffer.alloc(32, 0x2a);
  const fakeSessionStr = makeValidTelethonSession(2, 0x77);
  let invokeCount = 0;
  let capturedExceptIds: unknown[] = [];
  let addedHandler: ((u: unknown) => void) | null = null;
  let removedHandler: ((u: unknown) => void) | null = null;
  let disconnected = false;
  let qrShown = 0;
  let qrCleared = 0;
  const savedRecords: PersistAccountInput[] = [];

  const mockClient: MtprotoAuthClient = {
    session: { save: () => fakeSessionStr },
    connect: async () => {},
    disconnect: async () => {
      disconnected = true;
    },
    addEventHandler: (h) => {
      addedHandler = h;
    },
    removeEventHandler: (h) => {
      removedHandler = h;
    },
    _switchDC: async () => {
      throw new Error('unexpected DC switch');
    },
    getMe: async () => ({ id: '555000111', phone: '15550001111', firstName: 'Alice', username: 'alice', premium: true }),
    invoke: async (req) => {
      invokeCount++;
      assert.ok(req instanceof Api.auth.ExportLoginToken);
      capturedExceptIds = req.exceptIds ?? [];
      if (invokeCount === 1) {
        return new Api.auth.LoginToken({
          expires: Math.floor(Date.now() / 1000) + 30,
          token: tokenBytes,
        });
      }
      return new Api.auth.LoginTokenSuccess({
        authorization: new Api.auth.Authorization({
          user: new Api.User({
            id: toGramJsExceptIds(['555000111'])[0],
            firstName: 'Alice',
            username: 'alice',
            phone: '15550001111',
            premium: true,
          }),
        }),
      });
    },
  };

  const result = await loginWithQrCode({
    apiId: TEST_API_ID,
    apiHash: TEST_API_HASH,
    exceptIds: ['111222333', '444555666', '111222333'],
    pollIntervalMs: 25,
    unicode: true,
    columns: 80,
    createClient: () => mockClient,
    saveAccount: (rec) => savedRecords.push(rec),
    onQrUpdate: () => {
      qrShown++;
      setTimeout(() => {
        addedHandler?.(new Api.UpdateLoginToken());
      }, 15);
    },
    onClearQr: () => {
      qrCleared++;
    },
  });

  assert.equal(capturedExceptIds.length, 2, 'exceptIds should be deduplicated');
  assert.deepEqual(
    capturedExceptIds.map((x) => String(x)),
    ['111222333', '444555666']
  );
  assert.equal(qrShown, 1);
  assert.equal(qrCleared, 1);
  assert.equal(disconnected, true);
  assert.equal(removedHandler, addedHandler, 'event handler must be detached in finally');
  assert.equal(savedRecords.length, 1);
  assert.equal(savedRecords[0].telegram_user_id, '555000111');
  assert.equal(savedRecords[0].phone, '+15550001111');

  assert.equal(result.method, 'qr');
  assert.equal(result.accountId, '555000111');
  assert.equal(result.username, 'alice');
  assert.equal(result.isPremium, true);
  // Secret-free result contract
  assert.ok(!('session_string' in result));
  assert.ok(!('api_hash' in result));
  assert.ok(!JSON.stringify(result).includes(TEST_API_HASH));
  assert.ok(!JSON.stringify(result).includes(fakeSessionStr));
});

test('loginWithQrCode handles LoginTokenMigrateTo DC switch + ImportLoginToken and SESSION_PASSWORD_NEEDED 2FA SRP', async () => {
  const switchedDcs: number[] = [];
  let importedToken: Buffer | undefined;
  let srpCalled = false;
  let passwordPromptHint: string | null = null;
  const fakeSessionStr = makeValidTelethonSession(5, 0x55);
  const migrateBytes = Buffer.alloc(32, 0x9c);
  const saved: PersistAccountInput[] = [];

  const mockClient: MtprotoAuthClient = {
    session: { save: () => fakeSessionStr },
    connect: async () => {},
    disconnect: async () => {},
    _switchDC: async (dcId) => {
      switchedDcs.push(dcId);
    },
    getMe: async () => ({
      id: '999888777',
      phone: '15559998888',
      firstName: 'Bob',
      username: 'bob2fa',
      premium: false,
    }),
    invoke: async (req) => {
      if (req instanceof Api.auth.ExportLoginToken) {
        return new Api.auth.LoginTokenMigrateTo({
          dcId: 5,
          token: migrateBytes,
        });
      }
      if (req instanceof Api.auth.ImportLoginToken) {
        importedToken = Buffer.from(req.token);
        const err = new Error('SESSION_PASSWORD_NEEDED') as Error & { errorMessage?: string };
        err.errorMessage = 'SESSION_PASSWORD_NEEDED';
        throw err;
      }
      if (req instanceof Api.account.GetPassword) {
        return new Api.account.Password({
          hint: 'favorite color',
          currentAlgo: new Api.PasswordKdfAlgoUnknown(),
          newAlgo: new Api.PasswordKdfAlgoUnknown(),
          newSecureAlgo: new Api.SecurePasswordKdfAlgoUnknown(),
          srp_B: Buffer.alloc(0),
          srpId: toGramJsExceptIds(['1'])[0],
          secureRandom: Buffer.alloc(0),
        });
      }
      if (req instanceof Api.auth.CheckPassword) {
        assert.ok(srpCalled, 'computeCheck must run before CheckPassword');
        return {};
      }
      throw new Error(`Unexpected request: ${String((req as { className?: string })?.className)}`);
    },
  };

  const result = await loginWithQrCode({
    apiId: TEST_API_ID,
    apiHash: TEST_API_HASH,
    exceptIds: [],
    createClient: () => mockClient,
    saveAccount: (rec) => saved.push(rec),
    onPasswordRequired: async (hint) => {
      passwordPromptHint = hint;
      return 'SuperSecret2FAPass!';
    },
    computeSrpCheck: async (_pwdInfo, pwd) => {
      assert.equal(pwd, 'SuperSecret2FAPass!');
      srpCalled = true;
      return new Api.InputCheckPasswordEmpty() as unknown as Api.InputCheckPasswordSRP;
    },
  });

  assert.deepEqual(switchedDcs, [5]);
  assert.ok(importedToken && importedToken.equals(migrateBytes));
  assert.equal(passwordPromptHint, 'favorite color');
  assert.equal(srpCalled, true);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].telegram_user_id, '999888777');
  assert.equal(result.method, 'qr');
  assert.equal(result.username, 'bob2fa');
});

test('loginWithQrCode enforces maxCycles refresh cap, handles AUTH_TOKEN_EXPIRED, cancel abort, and maps API_ID errors', async () => {
  let fakeNow = 1_700_000_000_000;
  let calls = 0;

  const expiredClient: MtprotoAuthClient = {
    session: { save: () => '' },
    connect: async () => {},
    disconnect: async () => {},
    _switchDC: async () => {},
    getMe: async () => ({}),
    invoke: async () => {
      calls++;
      if (calls === 1) {
        const err = new Error('AUTH_TOKEN_EXPIRED') as Error & { errorMessage?: string };
        err.errorMessage = 'AUTH_TOKEN_EXPIRED';
        throw err;
      }
      return new Api.auth.LoginToken({
        expires: Math.floor(fakeNow / 1000) + 1,
        token: Buffer.alloc(32, calls),
      });
    },
  };

  await assert.rejects(
    () =>
      loginWithQrCode({
        apiId: TEST_API_ID,
        apiHash: TEST_API_HASH,
        exceptIds: [],
        maxCycles: 3,
        pollIntervalMs: 20,
        nowMs: () => fakeNow,
        createClient: () => expiredClient,
        onQrUpdate: () => {
          fakeNow += 2000;
        },
      }),
    /timed out after 3 refresh cycles/i
  );
  assert.equal(calls, 3);

  // AbortSignal cancellation
  const ac = new AbortController();
  let abortedDisconnect = false;
  let abortedCleared = false;
  const abortClient: MtprotoAuthClient = {
    session: { save: () => '' },
    connect: async () => {},
    disconnect: async () => {
      abortedDisconnect = true;
    },
    _switchDC: async () => {},
    getMe: async () => ({}),
    invoke: async () =>
      new Api.auth.LoginToken({
        expires: Math.floor(Date.now() / 1000) + 60,
        token: Buffer.alloc(32, 0x11),
      }),
  };

  await assert.rejects(
    () =>
      loginWithQrCode({
        apiId: TEST_API_ID,
        apiHash: TEST_API_HASH,
        exceptIds: [],
        pollIntervalMs: 20,
        signal: ac.signal,
        createClient: () => abortClient,
        onQrUpdate: () => ac.abort(),
        onClearQr: () => {
          abortedCleared = true;
        },
      }),
    /cancelled/i
  );
  assert.equal(abortedDisconnect, true);
  assert.equal(abortedCleared, true);

  // Error message mapping with --new-api hints
  assert.match(
    formatTelegramAuthError({ errorMessage: 'API_ID_PUBLISHED_FLOOD' }),
    /--new-api/
  );
  assert.match(
    formatTelegramAuthError({ errorMessage: 'API_ID_INVALID' }),
    /--new-api/
  );
  assert.match(
    formatTelegramAuthError({ errorMessage: 'AUTH_TOKEN_ALREADY_ACCEPTED' }),
    /already scanned/i
  );
});

test('importStringSession validates format, skips network/DB on dry-run, rejects revoked keys, and upserts cleanly', async () => {
  const validSession = makeValidTelethonSession(4, 0x33);
  const saved: PersistAccountInput[] = [];
  let connected = false;

  // Dry-run makes zero network calls and zero DB writes
  const dry = await importStringSession({
    sessionString: validSession,
    apiId: TEST_API_ID,
    apiHash: TEST_API_HASH,
    dryRun: true,
    createClient: () => {
      connected = true;
      throw new Error('should not connect in dry-run');
    },
    saveAccount: (rec) => saved.push(rec),
  });
  assert.deepEqual(dry, { dryRun: true, validFormat: true });
  assert.equal(connected, false);
  assert.equal(saved.length, 0);

  // Malformed strings rejected before network
  await assert.rejects(
    () => importStringSession({ sessionString: '   ', apiId: TEST_API_ID, apiHash: TEST_API_HASH }),
    /empty/i
  );
  await assert.rejects(
    () =>
      importStringSession({
        sessionString: '2notav1session',
        apiId: TEST_API_ID,
        apiHash: TEST_API_HASH,
      }),
    /version 1/i
  );

  // AUTH_KEY_UNREGISTERED writes zero rows and never echoes session
  await assert.rejects(
    () =>
      importStringSession({
        sessionString: validSession,
        apiId: TEST_API_ID,
        apiHash: TEST_API_HASH,
        createClient: () => ({
          session: new StringSession(''),
          connect: async () => {},
          disconnect: async () => {},
          _switchDC: async () => {},
          invoke: async () => ({}),
          getMe: async () => {
            const err = new Error(`AUTH_KEY_UNREGISTERED ${validSession}`) as Error & { errorMessage?: string };
            err.errorMessage = 'AUTH_KEY_UNREGISTERED';
            throw err;
          },
        }),
        saveAccount: (rec) => saved.push(rec),
      }),
    (err: unknown) => {
      const msg = (err as Error).message;
      assert.match(msg, /invalid, expired, or has been revoked/i);
      assert.ok(!msg.includes(validSession));
      return true;
    }
  );
  assert.equal(saved.length, 0);

  // Valid import saves cleanly and returns secret-free result
  const imported = await importStringSession({
    sessionString: validSession,
    apiId: TEST_API_ID,
    apiHash: TEST_API_HASH,
    createClient: () => ({
      session: { save: () => validSession },
      connect: async () => {},
      disconnect: async () => {},
      _switchDC: async () => {},
      invoke: async () => ({}),
      getMe: async () => ({
        id: '777111222',
        phone: '15557771111',
        firstName: 'Carol',
        username: 'carol_ok',
        premium: true,
      }),
    }),
    saveAccount: (rec) => saved.push(rec),
  });
  assert.ok(!('dryRun' in imported));
  assert.equal(imported.method, 'session');
  assert.equal(imported.accountId, '777111222');
  assert.equal(saved.length, 1);
  assert.ok(!JSON.stringify(imported).includes(validSession));
  assert.ok(!JSON.stringify(imported).includes(TEST_API_HASH));
});

test('DB persistence encrypts tg.api_hash with vault, isolates tg.* from AI settings reset, deduplicates by user ID, and redacts logs', () => {
  const tmpDir = makeTempDir();
  const fakeSession = makeValidTelethonSession(2, 0x61);
  const tokenUri = buildLoginTokenUri(Buffer.alloc(32, 0x88));

  try {
    const out = execTsxSync(
      [
        '-e',
        `
        import assert from 'node:assert/strict';
        import fs from 'node:fs';
        import { initializeCoreStorage, db } from './src/core/db.ts';
        import { LOG_PATH, appendDiagnosticLog, redactText } from './server/paths.ts';
        import { isVaultEncrypted } from './src/core/vault.ts';
        import { isEncryptedSecret } from './server/secretStore.ts';

        (async () => {
          await initializeCoreStorage();

          // 1. Save API credentials (encrypted with installation key)
          db.saveTelegramApiCredentials(${TEST_API_ID}, '${TEST_API_HASH}');
          const rawHash1 = db.getAiSettingRaw('tg.api_hash');
          assert.ok(rawHash1 && isEncryptedSecret(rawHash1), 'tg.api_hash must be encrypted at rest');
          assert.ok(!rawHash1.includes('${TEST_API_HASH}'));

          // 2. clearAiSettings preserves tg.* credentials; getAllAiSettings hides tg.*
          db.setAiSetting('ai.model', 'gemini-2.5-flash');
          assert.equal('tg.api_hash' in db.getAllAiSettings(), false);
          assert.equal('tg.api_id' in db.getAllAiSettings(), false);
          db.clearAiSettings();
          assert.deepEqual(db.getSavedTelegramApiCredentials(), {
            apiId: ${TEST_API_ID},
            apiHash: '${TEST_API_HASH}',
          });

          // 3. Upsert dedup by telegram_user_id (upgrades tg:<id> -> real phone without duplicate)
          db.upsertAccount({
            phone: 'tg:123456789',
            api_id: ${TEST_API_ID},
            api_hash: '${TEST_API_HASH}',
            session_string: '${fakeSession}',
            first_name: 'TempName',
            telegram_user_id: '123456789',
          });
          db.upsertAccount({
            phone: '+15551234567',
            api_id: ${TEST_API_ID},
            api_hash: '${TEST_API_HASH}',
            session_string: '${fakeSession}',
            first_name: 'RealName',
            username: 'realuser',
            telegram_user_id: '123456789',
          });
          const accounts = db.listAccountsDTO();
          assert.equal(accounts.length, 1, 'upsert by telegram_user_id must not create duplicates');
          assert.equal(accounts[0].phone, '+15551234567');
          assert.equal(accounts[0].telegram_user_id, '123456789');
          assert.deepEqual(db.listSavedTelegramUserIds(), ['123456789']);

          // 4. Logged-out accounts excluded from exceptIds
          db.updateAccountHealth('+15551234567', 'logged_out', 'revoked', false);
          assert.deepEqual(db.listSavedTelegramUserIds(), []);

          // 5. Vault upgrade encrypts BOTH account creds AND tg.api_hash with enc:v1:
          db.encryptAccountsWithVault('TestVaultPass#42');
          const vaultedHash = db.getAiSettingRaw('tg.api_hash');
          assert.ok(vaultedHash && isVaultEncrypted(vaultedHash), 'tg.api_hash must upgrade to enc:v1: vault');
          assert.equal(db.getSavedTelegramApiCredentials('TestVaultPass#42')?.apiHash, '${TEST_API_HASH}');
          db.decryptAccountsFromVault('TestVaultPass#42');
          assert.equal(db.getSavedTelegramApiCredentials()?.apiHash, '${TEST_API_HASH}');

          // 6. Redaction strips QR URI, StringSession, and api_hash from text and backup.log
          const redacted = redactText('err ${tokenUri} sess=${fakeSession} api_hash=${TEST_API_HASH}');
          assert.ok(!redacted.includes('tg://login?token=iIiI'));
          assert.ok(!redacted.includes('${fakeSession}'));
          assert.ok(!redacted.includes('${TEST_API_HASH}'));
          assert.ok(redacted.includes('tg://login?token=<REDACTED>'));

          appendDiagnosticLog('INFO', 'qr_leak_check', {
            msg: 'uri=${tokenUri} session=${fakeSession} hash=${TEST_API_HASH}',
            api_hash: '${TEST_API_HASH}',
            token: '${tokenUri}',
          });
          const logContent = fs.readFileSync(LOG_PATH, 'utf8');
          assert.ok(!logContent.includes('${tokenUri}'));
          assert.ok(!logContent.includes('${fakeSession}'));
          assert.ok(!logContent.includes('${TEST_API_HASH}'));
          console.log('OK');
        })().catch((err) => {
          console.error(err);
          process.exit(1);
        });
        `,
      ],
      { encoding: 'utf8', env: { ...process.env, TELEGRAM_STUDIO_DATA_DIR: tmpDir } }
    );
    assert.match(out, /OK/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI integration: auth login refuses --qr in --json/non-TTY, previews --qr/--session-stdin --dry-run safely', () => {
  const tmpDir = makeTempDir();
  const validSession = makeValidTelethonSession(2, 0x22);
  const env = { ...process.env, TELEGRAM_STUDIO_DATA_DIR: tmpDir };

  try {
    // --qr with --json must fail cleanly suggesting --phone or --session-stdin
    const qrJsonRefusal = spawnTsxSync(
      [
        'src/cli.ts',
        'auth', 'login', '--qr', '--json', '--ignore-config',
        '--api-id', String(ALT_API_ID),
        '--api-hash', ALT_API_HASH,
      ],
      { encoding: 'utf8', env }
    );
    assert.notEqual(qrJsonRefusal.status, 0);
    assert.match(`${qrJsonRefusal.stderr}\n${qrJsonRefusal.stdout}`, /--phone.*--session-stdin/i);
    assert.ok(!`${qrJsonRefusal.stderr}\n${qrJsonRefusal.stdout}`.includes(ALT_API_HASH));

    // --qr --dry-run --json succeeds without writing secrets
    const qrDry = spawnTsxSync(
      [
        'src/cli.ts',
        'auth', 'login', '--qr', '--dry-run', '--json', '--ignore-config',
        '--api-id', String(ALT_API_ID),
        '--api-hash', ALT_API_HASH,
      ],
      { encoding: 'utf8', env }
    );
    assert.equal(qrDry.status, 0, qrDry.stderr);
    const qrJson = JSON.parse(qrDry.stdout);
    assert.equal(qrJson.ok, true);
    assert.equal(qrJson.dry_run, true);
    assert.equal(qrJson.method, 'qr');
    assert.ok(!qrDry.stdout.includes(ALT_API_HASH));

    // --session-stdin --dry-run --json validates format with zero secret leaks and zero DB rows
    const sessDry = spawnTsxSync(
      [
        'src/cli.ts',
        'auth', 'login', '--session-stdin', '--dry-run', '--json', '--ignore-config',
        '--api-id', String(ALT_API_ID),
        '--api-hash', ALT_API_HASH,
      ],
      { input: `${validSession}\n`, encoding: 'utf8', env }
    );
    assert.equal(sessDry.status, 0, sessDry.stderr);
    const sessJson = JSON.parse(sessDry.stdout);
    assert.equal(sessJson.ok, true);
    assert.equal(sessJson.dry_run, true);
    assert.equal(sessJson.method, 'session');
    assert.equal(sessJson.valid_format, true);
    assert.ok(!sessDry.stdout.includes(validSession));
    assert.ok(!sessDry.stdout.includes(ALT_API_HASH));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
