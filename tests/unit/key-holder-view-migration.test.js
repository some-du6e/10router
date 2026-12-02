// Migration 007 adds apiKeys.holderView to a database from before it and
// leaves every existing key with none, so their GET /v1/key keeps every field.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, expect, afterEach, vi } from "vitest";

let tempDir;
const originalDataDir = process.env.DATA_DIR;

afterEach(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

it("adds the column and leaves existing keys showing everything", async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-mig007-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.resetModules();
  let { getAdapter } = await import("@/lib/db/driver.js");
  const db = await getAdapter();
  db.exec("ALTER TABLE apiKeys DROP COLUMN holderView");
  db.run(`INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt, budgetUsd) VALUES('k1', 'sk-old', 'Old', 'm', 1, '2026-01-01T00:00:00.000Z', 20)`);
  db.run("UPDATE _meta SET value = '6' WHERE key = 'schemaVersion'");

  db.instance?.close?.();
  delete global._dbAdapter;
  vi.resetModules();
  ({ getAdapter } = await import("@/lib/db/driver.js"));
  const upgraded = await getAdapter();
  expect(upgraded.all("PRAGMA table_info(apiKeys)").map((c) => c.name)).toContain("holderView");
  expect(upgraded.get("SELECT value FROM _meta WHERE key = 'schemaVersion'").value).toBe("7");
  const { getApiKeyById } = await import("@/lib/db/index.js");
  expect(await getApiKeyById("k1")).toMatchObject({ name: "Old", budgetUsd: 20, holderView: null });
});
