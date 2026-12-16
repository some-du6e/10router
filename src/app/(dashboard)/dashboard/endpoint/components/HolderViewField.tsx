"use client";

import { useState, type ComponentType } from "react";
import * as Shared from "@/shared/components/index.js";
import {
  BUDGET_INFO, BUDGET_LEVELS, HOLDER_PARTS, NEW_KEY_VIEW, PART_INFO, partApplies, sameView, viewSummary,
  type BudgetLevel, type HolderView,
} from "@/shared/utils/keyHolderView.js";

const SegmentedControl = Shared.SegmentedControl as unknown as ComponentType<{
  options: { value: string; label: string }[]; value: string; onChange: (v: string) => void; size?: string;
}>;
const Toggle = Shared.Toggle as unknown as ComponentType<{
  checked: boolean; onChange: (v: boolean) => void; label?: string; description?: string; disabled?: boolean; size?: string; ariaLabel?: string;
}>;

/**
 * "What the key holder sees": the budget as dollars, a percentage, one word
 * or nothing, then a switch per part of the /key page. The server applies it
 * to GET /v1/key and to refusals. `legacy`: the key predates the setting and
 * has none saved. `collapsed`: start as a one-line summary with Change.
 */
export default function HolderViewField({ view, onChange, legacy = false, collapsed = false }: {
  view: HolderView;
  onChange: (v: HolderView) => void;
  legacy?: boolean;
  collapsed?: boolean;
}) {
  const [open, setOpen] = useState(!collapsed);
  const label = <label className="text-sm font-medium text-text-main">What the key holder sees</label>;

  if (!open) {
    return (
      <div className="flex flex-col gap-1.5">
        {label}
        <div className="rounded-lg bg-surface-2 px-3 py-2 text-xs flex items-center justify-between gap-2">
          <span className="min-w-0">{viewSummary(view)}</span>
          <button type="button" onClick={() => setOpen(true)} className="shrink-0 font-semibold text-primary hover:underline">Change</button>
        </div>
      </div>
    );
  }

  const usable = HOLDER_PARTS.filter((p) => partApplies(p, view.budget));
  const shown = usable.filter((p) => !view.hide.includes(p)).length;
  const setPart = (part: (typeof HOLDER_PARTS)[number], on: boolean) =>
    onChange({ ...view, hide: on ? view.hide.filter((p) => p !== part) : [...view.hide, part] });

  return (
    <div className="flex flex-col gap-1.5">
      {label}
      {legacy && !sameView(view, NEW_KEY_VIEW) && (
        <div className="rounded-lg bg-surface-2 px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2">
          <span className="text-text-muted">This key is older than this setting, so it still shows everything. New keys start with less.</span>
          <button type="button" onClick={() => onChange({ budget: NEW_KEY_VIEW.budget, hide: [...NEW_KEY_VIEW.hide] })} className="font-semibold text-primary hover:underline">Use the new-key default</button>
        </div>
      )}
      <p className="text-xs text-text-muted">Budget</p>
      <div>
        <SegmentedControl
          size="sm"
          value={view.budget}
          onChange={(v) => onChange({ ...view, budget: v as BudgetLevel })}
          options={BUDGET_LEVELS.map((b) => ({ value: b, label: BUDGET_INFO[b].label }))}
        />
      </div>
      <p className="text-xs text-text-muted">{BUDGET_INFO[view.budget].hint}</p>
      <div className="mt-1 rounded-lg border border-border-subtle divide-y divide-border-subtle">
        {HOLDER_PARTS.map((part) => {
          const applies = partApplies(part, view.budget);
          return (
            <div key={part} className="px-3 py-2">
              <Toggle
                size="sm"
                checked={!view.hide.includes(part)}
                onChange={(on) => setPart(part, on)}
                disabled={!applies}
                ariaLabel={PART_INFO[part].label}
                label={PART_INFO[part].label}
                description={applies ? PART_INFO[part].hint : "Only with Dollars or Percent."}
              />
            </div>
          );
        })}
      </div>
      <div className="rounded-lg bg-surface-2 px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2">
        <span className="tabular-nums">
          <span className="text-text-muted">They&apos;d see:</span> <span className="font-semibold">{BUDGET_INFO[view.budget].sample}</span>
          <span className="text-text-muted">, {shown} of {usable.length} parts</span>
        </span>
        <a href="/key" target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-semibold text-primary hover:underline">
          Open their page<span className="material-symbols-outlined text-[14px]" aria-hidden="true">open_in_new</span>
        </a>
      </div>
      <p className="text-xs text-text-muted">Applies to the key holder page, to <code className="font-mono">GET /v1/key</code>, and to the error a refused request gets.</p>
    </div>
  );
}
