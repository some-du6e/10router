"use client";

import { useState } from "react";
import PropTypes from "prop-types";
import { Modal, Button, Input, ConfirmModal } from "@/shared/components";
import { budgetState } from "@/shared/utils/apiKeyLimits.js";
import { fmtUsdExact, isoToLocalInput, localInputToIso, buildKeyLimitsPayload } from "./keyFormat";
import StatusAlert from "./StatusAlert";
import KeyModelsField, { allowlistFor, modelsProblem } from "./KeyModelsField";
import HolderViewField from "./HolderViewField";
import { effectiveView, sameView } from "@/shared/utils/keyHolderView.js";

/**
 * Edit one key's limits: budget, allowed models, expiry, what its holder
 * sees, and reset its spend.
 * Mount it per key (key={apiKey.id}) while open; the form starts from the
 * key's saved limits. Saves through PUT /api/keys/[id]; onSaved gets the updated key.
 */
export default function KeyLimitsModal({ apiKey, onClose, onSaved, requireApiKey }) {
  const [budget, setBudget] = useState(apiKey.budgetUsd === null || apiKey.budgetUsd === undefined ? "" : String(apiKey.budgetUsd));
  // No allowlist is "Every model", shown as a choice rather than an empty list.
  const [modelsMode, setModelsMode] = useState(apiKey.allowedModels?.length ? "some" : "all");
  const [models, setModels] = useState(apiKey.allowedModels || []);
  const [modelsError, setModelsError] = useState("");
  // A key made before the setting has none saved (null) and shows everything.
  const savedView = effectiveView(apiKey.holderView);
  const [view, setView] = useState(savedView);
  const [expiry, setExpiry] = useState(isoToLocalInput(apiKey.expiresAt));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [confirmReset, setConfirmReset] = useState(false);

  const spend = budgetState(apiKey);

  const put = async (payload) => {
    const res = await fetch(`/api/keys/${apiKey.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Could not save the limits");
    return data.key;
  };

  const handleSave = async () => {
    // Blank (spaces included) clears the budget, as the API does.
    const trimmed = budget.trim();
    if (trimmed && (!Number.isFinite(Number(trimmed)) || Number(trimmed) < 0)) {
      setError("Budget must be a dollar amount of 0 or more, or empty for no budget.");
      return;
    }
    if (expiry && !localInputToIso(expiry)) {
      setError("Expiry is not a valid date.");
      return;
    }
    const problem = modelsProblem(modelsMode, models);
    if (problem) {
      setModelsError(problem);
      return;
    }
    setSaving(true);
    setError("");
    try {
      const payload = buildKeyLimitsPayload({ budget: trimmed, models: allowlistFor(modelsMode, models) || [], expiry, savedExpiresAt: apiKey.expiresAt });
      // Only a change is saved, so opening an older key's dialog doesn't give it a setting.
      if (!sameView(view, savedView)) payload.holderView = view;
      const key = await put(payload);
      onSaved(key);
      onClose();
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setConfirmReset(false);
    setSaving(true);
    setError("");
    try {
      onSaved(await put({ resetSpend: true }));
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Modal isOpen onClose={onClose} title={`Limits for "${apiKey.name}"`} size="lg">
        <div className="flex flex-col gap-4">
          {!requireApiKey && (
            <StatusAlert status={{ type: "warning", message: "\"Require API key\" is off, so a client can skip these limits by sending no key at all." }} />
          )}

          <div>
            <Input
              label="Budget (USD)"
              type="number"
              min="0"
              step="0.01"
              value={budget}
              onChange={(e) => setBudget(e.target.value)}
              placeholder="No budget"
              hint="Requests are refused once the key has spent this much. Leave empty for no budget. To top up, raise it."
            />
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface-2 px-3 py-2 text-xs">
              <span className="tabular-nums">
                Spent {fmtUsdExact(spend.spentUsd)}
                {apiKey.spendResetAt ? ` since ${new Date(apiKey.spendResetAt).toLocaleDateString()}` : ""}
                {apiKey.lifetimeSpentUsd > spend.spentUsd ? ` · ${fmtUsdExact(apiKey.lifetimeSpentUsd)} lifetime` : ""}
              </span>
              <Button size="sm" variant="outline" icon="restart_alt" disabled={saving || spend.spentUsd === 0} onClick={() => setConfirmReset(true)}>
                Reset spend
              </Button>
            </div>
          </div>

          <KeyModelsField
            mode={modelsMode}
            picked={models}
            error={modelsError}
            onChange={(mode, picked) => { setModelsMode(mode); setModels(picked); setModelsError(""); }}
          />

          <Input
            label="Expires"
            type="datetime-local"
            value={expiry}
            onChange={(e) => setExpiry(e.target.value)}
            hint="Leave empty for a key that never expires."
          />

          <HolderViewField view={view} onChange={setView} legacy={!apiKey.holderView} />

          {error && <StatusAlert status={{ type: "error", message: error }} />}

          <div className="flex gap-2">
            <Button onClick={handleSave} fullWidth disabled={saving}>{saving ? "Saving..." : "Save limits"}</Button>
            <Button onClick={onClose} variant="ghost" fullWidth>Cancel</Button>
          </div>
        </div>
      </Modal>

      <ConfirmModal
        isOpen={confirmReset}
        onClose={() => setConfirmReset(false)}
        onConfirm={handleReset}
        title="Reset spend"
        message={`Start "${apiKey.name}" back at $0 against its budget? Its usage history is kept.`}
      />
    </>
  );
}

KeyLimitsModal.propTypes = {
  apiKey: PropTypes.object.isRequired,
  onClose: PropTypes.func.isRequired,
  onSaved: PropTypes.func.isRequired,
  requireApiKey: PropTypes.bool,
};
