// Per-key "what the key holder sees": one nullable JSON column on apiKeys.
// Existing keys get NULL, which shows everything, so nothing reading their
// GET /v1/key loses a field. See src/shared/utils/keyHolderView.ts.
import { TABLES } from "../schema.js";

const migration = {
  version: 7,
  name: "key-holder-view",
  up(db) {
    const existing = new Set(db.all("PRAGMA table_info(apiKeys)").map((c) => c.name));
    if (!existing.has("holderView")) db.exec(`ALTER TABLE apiKeys ADD COLUMN holderView ${TABLES.apiKeys.columns.holderView}`);
  },
};

export default migration;
