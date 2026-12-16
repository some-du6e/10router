"use client";

import { useEffect, useRef, useState, type ComponentType, type KeyboardEvent, type ReactNode } from "react";
import * as Shared from "@/shared/components/index.js";
import { getModelsByProviderId } from "@/shared/constants/models.js";
import { getProviderAlias } from "@/shared/constants/providers.js";
import StatusAlert from "./StatusAlert.js";
import { addModel, buildModelCatalog, catalogMatches, type ModelCatalog } from "./allowlistCatalog.js";

const SegmentedControl = Shared.SegmentedControl as unknown as ComponentType<{
  options: { value: string; label: string }[]; value: string; onChange: (v: string) => void; size?: string;
}>;
const Alert = StatusAlert as unknown as ComponentType<{ status: { type: string; message: string } }>;

/** "unset": a new key nobody chose for yet; "some": the listed models; "all": every model. */
export type ModelsMode = "unset" | "some" | "all";

export function modelsProblem(mode: ModelsMode, picked: string[]): string {
  if (mode === "unset") return "Choose which models this key can use.";
  if (mode === "some" && picked.length === 0) return "Pick at least one model, or choose Every model.";
  return "";
}

/** The allowlist to save: null for every model. */
export const allowlistFor = (mode: ModelsMode, picked: string[]) => (mode === "all" ? null : picked);

// ModelSelectModal.js chip, added / not added.
const chipClass = (on: boolean) => `px-2 py-1 rounded-xl text-xs font-medium transition-all border hover:cursor-pointer flex items-center gap-1 ${on
  ? "bg-primary border-primary text-white hover:bg-primary-hover"
  : "bg-surface border-border text-text-main hover:border-primary/50 hover:bg-primary/5"}`;

/** Loaded once per field: combos and the models of active connections. */
function useCatalog(): ModelCatalog {
  const [catalog, setCatalog] = useState<ModelCatalog>({ combos: [], groups: [] });
  useEffect(() => {
    let live = true;
    const get = (url: string) => fetch(url).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    Promise.all([get("/api/providers"), get("/api/combos"), get("/api/models/custom")]).then(([p, c, m]) => {
      if (!live) return;
      setCatalog(buildModelCatalog({
        connections: p?.connections || [],
        combos: c?.combos || [],
        customModels: m?.models || [],
        providerModels: (id) => getModelsByProviderId(id) as { id?: string }[],
        aliasOf: (id) => getProviderAlias(id) as string,
      }));
    });
    return () => { live = false; };
  }, []);
  return catalog;
}

/**
 * "Models it can use": "Only the ones I pick" or "Every model", never left
 * to mean every model by being empty. Picked models are chips with a search
 * box on the same line; the list opens under it only while adding.
 * `sameAs` offers other keys' lists to copy (Create API Key).
 */
export default function KeyModelsField({ mode, picked, onChange, error, sameAs = [] }: {
  mode: ModelsMode;
  picked: string[];
  onChange: (mode: ModelsMode, picked: string[]) => void;
  error?: string;
  sameAs?: { name: string; models: string[] }[];
}) {
  const catalog = useCatalog();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // A click anywhere outside the field closes the list.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) { setOpen(false); setQuery(""); }
    };
    // Escape closes the list, not the dialog around it: Modal listens on
    // document, so stop the key here, before it bubbles there.
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || !boxRef.current?.contains(e.target as Node)) return;
      e.stopPropagation();
      setOpen(false);
      setQuery("");
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const setPicked = (next: string[]) => onChange("some", next);
  const toggle = (m: string) => setPicked(picked.includes(m) ? picked.filter((x) => x !== m) : [...picked, m]);
  const found = catalogMatches(catalog, query);
  const typed = query.trim();
  const noMatch = !!typed && found.length === 0;
  const q = typed.toLowerCase();

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Backspace" && !query && picked.length) { setPicked(picked.slice(0, -1)); return; }
    if (e.key !== "Enter") return;
    e.preventDefault();
    if (typed && found.length === 1) { setPicked(addModel(picked, found[0])); setQuery(""); }
    else if (noMatch) { setPicked(addModel(picked, typed)); setQuery(""); }
  };

  const section = (title: string, items: string[], withAll: boolean, ic?: string): ReactNode => {
    const shown = items.filter((m) => !q || m.toLowerCase().includes(q));
    if (!shown.length) return null;
    const allOn = shown.every((m) => picked.includes(m));
    return (
      <div key={title}>
        <div className="flex items-center gap-1.5 mb-1 py-0.5">
          {ic && <span className="material-symbols-outlined text-[14px] text-primary" aria-hidden="true">{ic}</span>}
          <span className="text-xs font-medium text-primary">{title}</span>
          {withAll && (
            <button type="button" className="ml-auto text-[11px] font-medium text-text-muted hover:text-primary"
              onClick={() => setPicked(allOn ? picked.filter((m) => !shown.includes(m)) : [...new Set([...picked, ...shown])])}>
              {allOn ? "None" : "All"}
            </button>
          )}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {shown.map((m) => {
            const on = picked.includes(m);
            return (
              <button key={m} type="button" aria-pressed={on} className={chipClass(on)} onClick={() => { toggle(m); inputRef.current?.focus(); }}>
                {on && <span className="material-symbols-outlined leading-none" style={{ fontSize: 10 }} aria-hidden="true">check</span>}
                {m}
              </button>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <div>
      <label className="mb-1.5 block text-sm font-medium">Models it can use</label>
      <div>
        <SegmentedControl
          size="sm"
          value={mode}
          onChange={(v) => onChange(v as ModelsMode, picked)}
          options={[{ value: "some", label: "Only the ones I pick" }, { value: "all", label: "Every model" }]}
        />
      </div>
      {mode === "all" && (
        <div className="mt-2">
          <Alert status={{ type: "warning", message: "This key can use every model, the most expensive ones included, and any you connect later." }} />
        </div>
      )}
      {mode === "some" && (
        <div className="mt-2">
          <div ref={boxRef} className={`rounded-[10px] border ${open ? "border-primary/50" : "border-border"} bg-surface px-2 py-1.5`}>
            <div className="flex flex-wrap items-center gap-1.5">
              {picked.map((m) => (
                <span key={m} className={`${chipClass(true)} pr-1`}>
                  {m}
                  <button type="button" onClick={() => setPicked(picked.filter((x) => x !== m))} className="rounded-full hover:bg-white/20 leading-none" aria-label={`Remove ${m}`} title={`Remove ${m}`}>
                    <span className="material-symbols-outlined leading-none" style={{ fontSize: 12 }} aria-hidden="true">close</span>
                  </button>
                </span>
              ))}
              <div className="relative flex-1 min-w-[150px]">
                <span className="material-symbols-outlined text-[14px] absolute left-1 top-1/2 -translate-y-1/2 text-text-muted" aria-hidden="true">search</span>
                <input
                  ref={inputRef}
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onFocus={() => setOpen(true)}
                  onKeyDown={onKeyDown}
                  placeholder={picked.length ? "Add another..." : "Search models to add..."}
                  aria-label="Search models to add"
                  className="w-full pl-6 pr-1 py-1 bg-transparent text-xs outline-none"
                />
              </div>
            </div>
            {open && (
              <div className="mt-1.5 pt-2 border-t border-border-subtle max-h-[200px] overflow-y-auto custom-scrollbar space-y-2 pr-1">
                {sameAs.length > 0 && !q && (
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-text-muted">
                    Same as
                    {sameAs.map((k) => (
                      <button key={k.name} type="button" onClick={() => setPicked([...k.models])}
                        className="px-2 py-1 rounded-xl border border-dashed border-border text-text-main hover:border-primary/50 hover:text-primary">
                        {k.name} <span className="text-text-muted">({k.models.length})</span>
                      </button>
                    ))}
                  </div>
                )}
                {section("Combos", catalog.combos, false, "layers")}
                {catalog.groups.map((g) => section(g.name, g.models, true))}
                {noMatch && (
                  <button type="button" onClick={() => { setPicked(addModel(picked, typed)); setQuery(""); inputRef.current?.focus(); }}
                    className="w-full text-left text-xs text-text-muted hover:text-primary py-1">
                    <span className="material-symbols-outlined text-[14px] align-[-3px]" aria-hidden="true">add</span> Add <span className="font-mono text-text-main">{typed}</span> as an id, alias or combo <span className="opacity-70">(Enter)</span>
                  </button>
                )}
                {!noMatch && found.length === 0 && <p className="text-xs text-text-muted">No connected models yet. Type an id, alias or combo and press Enter.</p>}
                <div className="flex justify-end">
                  <button type="button" onClick={() => { setOpen(false); setQuery(""); }} className="text-[11px] font-semibold text-text-muted hover:text-primary">Done</button>
                </div>
              </div>
            )}
          </div>
          <p className="mt-1 text-[11px] text-text-muted">Each model is allowed from every provider that serves it. If Codex uses this key, apply its settings again on the CLI Tools page after a change.</p>
        </div>
      )}
      {error && <p className="mt-1 text-[11px] text-red-500">{error}</p>}
    </div>
  );
}
