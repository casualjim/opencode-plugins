import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { DEFAULT_SETTINGS, type JjSettings } from "./types.js";

export function settingsFile() {
  const config = process.env.OPENCODE_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");
  return join(config, "jj.json");
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? { ...value } : {};
}

function limit(value: unknown, fallback: number, min: number, max: number) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, Math.floor(number))) : fallback;
}

export function createSettingsStore(file: string, options: unknown = {}) {
  function read() {
    try {
      return record(JSON.parse(readFileSync(file, "utf8")));
    } catch (error) {
      if (error instanceof SyntaxError || (error instanceof Error && "code" in error && error.code === "ENOENT")) return {};
      throw error;
    }
  }

  return {
    settingsFile: file,
    getSettings(): JjSettings {
      const values = { ...record(options), ...read() };
      return {
        silentCheckpoints: values.silentCheckpoints === true,
        promptForInit: values.promptForInit !== false,
        promptForPublishMode: values.promptForPublishMode !== false,
        autoSyncOnPublish: values.autoSyncOnPublish !== false,
        maxCheckpoints: limit(values.maxCheckpoints, DEFAULT_SETTINGS.maxCheckpoints, 10, 5000),
        checkpointListLimit: limit(values.checkpointListLimit, DEFAULT_SETTINGS.checkpointListLimit, 5, 200),
        restoreMode: String(values.restoreMode ?? "").toLowerCase() === "operation" ? "operation" : "file",
      };
    },
    updateSetting<K extends keyof JjSettings>(key: K, value: JjSettings[K]) {
      mkdirSync(dirname(file), { recursive: true });
      const temporary = `${file}.${randomUUID()}.tmp`;
      writeFileSync(temporary, JSON.stringify({ ...read(), [key]: value }, null, 2) + "\n", { mode: 0o600 });
      renameSync(temporary, file);
    },
  };
}

export type SettingsStore = ReturnType<typeof createSettingsStore>;
