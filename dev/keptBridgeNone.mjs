// Bridge stubs for tests whose fixtures hold no kept original sound (utils/keepAudioBackup.ts): spread into a __BRIDGE__ mock.
const unused = async () => { throw new Error('unused'); };
export const KEPT_BRIDGE_NONE = {
  backupKeptCheck: async () => [], keepAudioVerify: unused, backupWriteKept: unused,
  backupKeptStage: unused, backupKeptPromote: unused, keepAudioVerifyStaged: unused,
};
