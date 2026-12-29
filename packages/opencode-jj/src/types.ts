export const STATUS_KEY = "jj";
export const DEFAULT_MAX_CHECKPOINTS = 200;
export const DEFAULT_CHECKPOINT_LIST_LIMIT = 30;

export type Checkpoint = {
  entryId: string;
  origin?: string;
  revision: string;
  timestamp: number;
  changeId?: string;
  changeIdShort?: string;
  operationId?: string;
  operationIdShort?: string;
  postOperationId?: string;
  postOperationIdShort?: string;
  postRevision?: string;
};

export type RestoreMode = "file" | "operation";

export type JjSettings = {
  silentCheckpoints: boolean;
  maxCheckpoints: number;
  checkpointListLimit: number;
  promptForInit: boolean;
  promptForPublishMode: boolean;
  autoSyncOnPublish: boolean;
  restoreMode: RestoreMode;
};

export const DEFAULT_SETTINGS: JjSettings = {
  silentCheckpoints: false,
  maxCheckpoints: DEFAULT_MAX_CHECKPOINTS,
  checkpointListLimit: DEFAULT_CHECKPOINT_LIST_LIMIT,
  promptForInit: true,
  promptForPublishMode: true,
  autoSyncOnPublish: true,
  restoreMode: "file",
};
