"use client";

import { useState, type ChangeEvent, type ComponentType, type ReactNode } from "react";
import * as Shared from "@/shared/components/index.js";
import { NEW_KEY_VIEW, type HolderView } from "@/shared/utils/keyHolderView.js";
import { localInputToIso } from "./keyFormat.js";
import StatusAlert from "./StatusAlert.js";
import KeyModelsField, { allowlistFor, modelsProblem, type ModelsMode } from "./KeyModelsField";
import HolderViewField from "./HolderViewField";

const Modal = Shared.Modal as unknown as ComponentType<{ isOpen: boolean; onClose: () => void; title: string; size?: string; children?: ReactNode }>;
const Button = Shared.Button as unknown as ComponentType<{ onClick?: () => void; fullWidth?: boolean; disabled?: boolean; variant?: string; children?: ReactNode }>;
const Input = Shared.Input as unknown as ComponentType<{
  label: string; value: string; onChange: (e: ChangeEvent<HTMLInputElement>) => void; placeholder?: string; hint?: string;
  type?: string; min?: string; step?: string;
}>;
const Alert = StatusAlert as unknown as ComponentType<{ status: { type: string; message: string } }>;

interface ExistingKey {
  name?: string;
  allowedModels?: string[] | null;
}

/**
 * Create API Key with its limits up front, so a key nobody goes back to
 * doesn't quietly get every model: Create refuses until models are picked or
 * "Every model" is chosen on purpose. Budget and expiry are optional. The
 * holder view starts at the new-key default. `onCreated` gets the new key's
 * secret; the dialog stays open on a failed save.
 */
export default function CreateKeyModal({ isOpen, onClose, onCreated, existingKeys }: {
  isOpen: boolean;
  onClose: () => void;
  onCreated: (secret: string) => void | Promise<void>;
  existingKeys: ExistingKey[];
}) {
  const [name, setName] = useState("");
  const [mode, setMode] = useState<ModelsMode>("unset");
  const [picked, setPicked] = useState<string[]>([]);
  const [modelsError, setModelsError] = useState("");
  const [budget, setBudget] = useState("");
  const [expiry, setExpiry] = useState("");
  const [view, setView] = useState<HolderView>({ budget: NEW_KEY_VIEW.budget, hide: [...NEW_KEY_VIEW.hide] });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const sameAs = existingKeys
    .filter((k) => k.name && k.allowedModels?.length)
    .map((k) => ({ name: k.name as string, models: k.allowedModels as string[] }));

  const reset = () => {
    setName(""); setMode("unset"); setPicked([]); setModelsError(""); setBudget(""); setExpiry("");
    setView({ budget: NEW_KEY_VIEW.budget, hide: [...NEW_KEY_VIEW.hide] }); setError("");
  };
  const close = () => { if (!saving) { reset(); onClose(); } };

  const create = async () => {
    const problem = modelsProblem(mode, picked);
    if (problem) { setModelsError(problem); return; }
    const trimmed = budget.trim();
    if (trimmed && (!Number.isFinite(Number(trimmed)) || Number(trimmed) < 0)) {
      setError("Budget must be a dollar amount of 0 or more, or empty for no budget.");
      return;
    }
    if (expiry && !localInputToIso(expiry)) { setError("Expiry is not a valid date."); return; }
    setSaving(true);
    setError("");
    try {
      const res = await fetch("/api/keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          allowedModels: allowlistFor(mode, picked),
          budgetUsd: trimmed === "" ? null : Number(trimmed),
          expiresAt: localInputToIso(expiry),
          holderView: view,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not create the key");
      reset();
      await onCreated(data.key);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={close} title="Create API Key" size="lg">
      <div className="flex flex-col gap-4">
        <Input label="Key Name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Production Key" />
        <KeyModelsField
          mode={mode}
          picked={picked}
          error={modelsError}
          sameAs={sameAs}
          onChange={(m, p) => { setMode(m); setPicked(p); setModelsError(""); }}
        />
        <div className="grid gap-4 sm:grid-cols-2">
          <Input label="Budget (USD)" type="number" min="0" step="0.01" value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="No budget" hint="Optional. Empty means no cap." />
          <Input label="Expires" type="datetime-local" value={expiry} onChange={(e) => setExpiry(e.target.value)} hint="Optional. Empty never expires." />
        </div>
        <HolderViewField view={view} onChange={setView} collapsed />
        {error && <Alert status={{ type: "error", message: error }} />}
        <div className="flex gap-2">
          <Button onClick={create} fullWidth disabled={!name.trim() || saving}>{saving ? "Creating..." : "Create"}</Button>
          <Button onClick={close} variant="ghost" fullWidth>Cancel</Button>
        </div>
      </div>
    </Modal>
  );
}
