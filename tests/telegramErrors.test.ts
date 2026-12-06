import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyTelegramError,
  extractFloodSeconds,
  isFatalTelegramError,
  isTelegramPermissionError,
} from '../server/telegramErrors.ts';

test('flood waits are extracted from common Telegram errors', () => {
  assert.equal(extractFloodSeconds({ errorMessage: 'FLOOD_WAIT_42' }), 42);
  assert.equal(extractFloodSeconds({ seconds: 7 }), 7);
  assert.equal(extractFloodSeconds(new Error('A wait of 12 seconds is required')), 12);
});

test('permission failures are distinguished from transient network errors', () => {
  assert.equal(isTelegramPermissionError({ errorMessage: 'CHAT_WRITE_FORBIDDEN' }), true);
  assert.equal(isTelegramPermissionError({ errorMessage: 'USER_NOT_PARTICIPANT' }), true);
  assert.equal(classifyTelegramError({ errorMessage: 'CHAT_WRITE_FORBIDDEN' }), 'permission');
  assert.equal(classifyTelegramError({ errorMessage: 'CHAT_SEND_PHOTOS_FORBIDDEN' }), 'permission');
  assert.equal(classifyTelegramError({ errorMessage: 'CHANNEL_PRIVATE' }), 'permission');
  assert.equal(isFatalTelegramError({ errorMessage: 'CHANNEL_PRIVATE' }), false);
  assert.equal(classifyTelegramError({ errorMessage: 'ECONNRESET' }), 'transient');
  assert.equal(classifyTelegramError({ errorMessage: 'RPC_CALL_FAIL' }), 'transient');
  assert.equal(classifyTelegramError({ errorMessage: 'AUTH_KEY_UNREGISTERED' }), 'fatal_auth');
  assert.equal(classifyTelegramError(new Error('something unexpected')), 'unknown');
});
