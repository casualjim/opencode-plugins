import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { stackCommand } from "../src/commands.js";
import { createSettingsStore } from "../src/settings.js";

test("stack tool keeps the source command defaults and flags", () => {
  expect(stackCommand({ action: " Publish ", remote: "origin", draft: true })).toEqual({
    name: "jj-pr-publish", args: "--dry-run --draft --remote origin", safeDefault: true,
  });
  expect(stackCommand({ action: "publish", dryRun: false, args: "--remote upstream" })).toEqual({
    name: "jj-pr-publish", args: "--remote upstream", safeDefault: false,
  });
  expect(stackCommand({ action: "close", remote: "origin", args: "--keep-bookmarks" }).args).toBe("--remote origin --keep-bookmarks");
  expect(stackCommand({ action: "settings-reload" }).args).toBe("reload");
  expect(stackCommand({ action: "checkpoints" }).args).toBe("plain");
  expect(() => stackCommand({ action: "unknown" })).toThrow("Unsupported action");
});

test("JJ settings retain source bounds, apply overrides, and read saved values", () => {
  const dir = mkdtempSync(join(tmpdir(), "opencode-jj-settings-"));
  try {
    const file = join(dir, "jj.json");
    const store = createSettingsStore(file, { promptForInit: false, maxCheckpoints: 5001 });
    expect(store.getSettings()).toEqual({
      silentCheckpoints: false, maxCheckpoints: 5000, checkpointListLimit: 30,
      promptForInit: false, promptForPublishMode: true, autoSyncOnPublish: true, restoreMode: "file",
    });
    writeFileSync(file, JSON.stringify({ checkpointListLimit: 2, maxCheckpoints: 200.9, restoreMode: "OPERATION" }));
    expect(store.getSettings()).toMatchObject({ maxCheckpoints: 200, checkpointListLimit: 5, restoreMode: "operation" });
    store.updateSetting("silentCheckpoints", true);
    expect(createSettingsStore(file).getSettings()).toMatchObject({ silentCheckpoints: true, restoreMode: "operation" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
