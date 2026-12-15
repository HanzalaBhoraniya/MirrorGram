export {
  cancelAccountAuth,
  checkAllAccountsHealth,
  discoverRolesForPair,
  listAccountChannelDialogs,
  logoutAccountSession,
  registerChannelManual,
  repairSavedChannelEntity,
  runPermissionMatrixRefresh,
  startAccountAuth,
  verifyAccountAuth,
  type DialogChannelPreview,
} from '../../server/telegramClient.ts';

export * from '../../server/sessionBridge.ts';
export * from '../../server/telegramErrors.ts';
