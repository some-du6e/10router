"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type ComponentType, type CSSProperties, type FormEvent, type ReactNode } from "react";
import * as Shared from "@/shared/components/index.js";
import LogoMark from "@/shared/components/LogoMark";
import useThemeStore from "@/store/themeStore.js";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard.js";
import { SECRET_INPUT_PROPS } from "@/shared/components/Input.js";
import { budgetState } from "@/shared/utils/apiKeyLimits.js";
import { fmtUsdExact } from "@/app/(dashboard)/dashboard/endpoint/components/keyFormat.js";
import { fmtCount, fmtRelative } from "@/app/(dashboard)/dashboard/accounts/[id]/formatters.js";
import { LOW_AT, LEGACY_KEY_VIEW, partApplies, type BudgetLevel, type BudgetStatus, type HolderPart } from "@/shared/utils/keyHolderView.js";
import {
  balanceCurl, claudeModelEnv, claudeSettings, claudeShell, codexConfig, defaultModel, keyFromHash,
  maskForDisplay, openaiCurl, openaiEnv, type Os,
} from "./setupSnippets.js";
import login from "../login/login.module.css";
import styles from "./key.module.css";

// The shared components are untyped JavaScript; these are the props used here.
const Badge = Shared.Badge as unknown as ComponentType<{ variant?: string; size?: string; dot?: boolean; children?: ReactNode }>;
const Button = Shared.Button as unknown as ComponentType<{
  variant?: string; size?: string; icon?: string; type?: "button" | "submit"; className?: string; loading?: boolean;
  disabled?: boolean; onClick?: () => void; children?: ReactNode;
}>;
const SegmentedControl = Shared.SegmentedControl as unknown as ComponentType<{
  options: { value: string; label: string }[]; value: string; onChange: (v: string) => void; size?: string;
}>;

/** GET /v1/key's `data`, after the server applied the key's holder view. */
interface KeyData {
  name?: string | null;
  label: string;
  is_active: boolean;
  limit?: number | null;
  usage?: number;
  limit_remaining?: number | null;
  budget_exhausted: boolean;
  budget_status?: BudgetStatus;
  limit_used_fraction?: number | null;
  usage_reset_at?: string | null;
  requests?: number;
  last_used_at?: string | null;
  allowed_models: string[] | null;
  expires_at?: string | null;
  expired: boolean;
  holder_view?: { budget: BudgetLevel; hidden: HolderPart[] };
}

type Tab = "claude" | "codex" | "openai";

const noSubscribe = () => () => {};

const icon = (name: string, size = 18, extra = "") => (
  <span className={`material-symbols-outlined ${extra}`} style={{ fontSize: size }} aria-hidden="true">{name}</span>
);
const fmtDate = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
const Code = ({ children }: { children: ReactNode }) => <code className="px-1 bg-black/5 dark:bg-white/5 rounded font-mono">{children}</code>;
const Muted = ({ children }: { children: ReactNode }) => <p className="text-xs text-text-muted leading-relaxed">{children}</p>;

export default function KeyHolderPage() {
  const toggleTheme = useThemeStore((s: { toggleTheme: () => void }) => s.toggleTheme);
  const { copied, copy } = useCopyToClipboard() as { copied: string | null; copy: (text: string, id?: string) => void };
  // The key lives in this state only: never storage, never the URL after load.
  const [heldKey, setHeldKey] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [revealInput, setRevealInput] = useState(false);
  const [phase, setPhase] = useState<"entry" | "loading" | "ready">("entry");
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<KeyData | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [model, setModel] = useState("");
  const [tab, setTab] = useState<Tab>("claude");
  const [os, setOs] = useState<Os>("unix");
  const [reveal, setReveal] = useState(false);
  const [checkedAt, setCheckedAt] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // This server's own address: setup points apps at it. Empty while rendering on the server.
  const origin = useSyncExternalStore(noSubscribe, () => window.location.origin, () => "");
  const inputRef = useRef<HTMLInputElement>(null);
  // Only the latest check may land: a slow answer for a key the holder
  // already replaced must not show.
  const run = useRef(0);

  const baseUrl = `${origin}/v1`;

  async function check(key: string, { quiet = false } = {}) {
    const id = ++run.current;
    setError(null);
    if (quiet) setRefreshing(true);
    else setPhase("loading");
    const headers = { Authorization: `Bearer ${key}` };
    try {
      const res = await fetch("/v1/key", { headers, cache: "no-store" });
      const body = await res.json().catch(() => null);
      if (id !== run.current) return;
      if (!res.ok || !body?.data) {
        setHeldKey(null);
        setPhase("entry");
        setError(res.status === 401
          ? "That key wasn't recognized. Check you copied all of it, or ask whoever gave it to you."
          : body?.error?.message || `The server answered ${res.status}.`);
        return;
      }
      // The models this key may use (the server applies its allowlist).
      const list = await fetch("/v1/models", { headers, cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      if (id !== run.current) return;
      const ids: string[] = Array.isArray(list?.data) ? list.data.map((m: { id?: unknown }) => m?.id).filter((m: unknown): m is string => typeof m === "string") : [];
      setHeldKey(key);
      setData(body.data);
      setModels(ids);
      setModel((current) => (ids.includes(current) ? current : defaultModel(ids)));
      setCheckedAt(new Date().toISOString());
      setPhase("ready");
      setDraft("");
    } catch {
      if (id !== run.current) return;
      setHeldKey(null);
      setPhase("entry");
      setError("Couldn't reach 10router. Check your connection and try again.");
    } finally {
      if (id === run.current) setRefreshing(false);
    }
  }

  useEffect(() => {
    // A link can carry the key in its fragment (/key#key=sk-…), which never
    // reaches the server. Read it once and wipe it from the address bar and
    // this history entry.
    const fromHash = keyFromHash(window.location.hash);
    if (window.location.hash) history.replaceState(null, "", window.location.pathname + window.location.search);
    // Reading the address bar is the one sync with the outside this page needs on load.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (fromHash) void check(fromHash);
  }, []);

  useEffect(() => {
    if (phase === "entry" && error) inputRef.current?.focus();
  }, [phase, error]);

  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const v = draft.trim();
    if (v) void check(v);
  };

  const forget = () => {
    run.current++;
    setHeldKey(null);
    setDraft("");
    setData(null);
    setModels([]);
    setError(null);
    setReveal(false);
    setRevealInput(false);
    setRefreshing(false);
    setPhase("entry");
  };

  return (
    <main className={`${login.page} ${styles.page}`}>
      <div className={login.atmosphere} aria-hidden="true">
        <svg viewBox="0 0 1440 900" preserveAspectRatio="xMidYMid slice">
          <g className={login.routes}>
            <path d="M-80 650h290q40 0 40-40V330q0-40 40-40h160" />
            <path d="M-50 690h320q40 0 40-40V390q0-40 40-40h100" />
            <path d="M990 550h130q40 0 40-40V240q0-40 40-40h320" />
            <path d="M990 610h190q40 0 40-40V300q0-40 40-40h230" />
            <path d="M380 950V790q0-40 40-40h60" />
            <path d="M1050-60v150q0 40-40 40h-70" />
          </g>
          <g className={login.nodes}>
            <circle cx="210" cy="650" r="4" /><circle cx="310" cy="450" r="3" />
            <circle cx="1160" cy="360" r="4" /><circle cx="1280" cy="260" r="3" />
            <circle cx="380" cy="850" r="3" /><circle cx="1050" cy="90" r="3" />
          </g>
        </svg>
      </div>

      <button type="button" className={login.themeToggle} onClick={toggleTheme} aria-label="Toggle color theme">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <path d="M20.5 13A8.5 8.5 0 0 1 11 3.5 8.5 8.5 0 1 0 20.5 13Z" />
        </svg>
      </button>

      <div className={`${login.content} ${phase === "ready" ? styles.wide : ""}`}>
        <div className={login.brand}>
          <div className={login.mark}><LogoMark /></div>
          <span>10router</span>
        </div>

        {phase === "entry" && (
          <section className={login.card} aria-labelledby="kh-heading">
            <header className={login.heading}>
              <h1 id="kh-heading">Check your key.</h1>
              <p>Paste the API key you were given to see how much of its budget is left and how to set it up.</p>
            </header>
            <form className={login.form} onSubmit={onSubmit}>
              <div className={login.field}>
                <label htmlFor="kh-key">API key</label>
                <div className={login.inputWrap}>
                  <input
                    id="kh-key"
                    ref={inputRef}
                    name="key"
                    placeholder="sk-…"
                    required
                    {...SECRET_INPUT_PROPS}
                    style={revealInput ? undefined : (SECRET_INPUT_PROPS.style as CSSProperties)}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    aria-invalid={!!error}
                    aria-describedby={error ? "kh-error" : undefined}
                    autoFocus
                  />
                  <button type="button" className={login.reveal} aria-label={revealInput ? "Hide key" : "Show key"} aria-pressed={revealInput} onClick={() => setRevealInput(!revealInput)}>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
                      <circle cx="12" cy="12" r="3" />
                      {revealInput && <path d="m3 3 18 18" />}
                    </svg>
                  </button>
                </div>
              </div>
              {error && <p id="kh-error" role="alert" className={login.error}>{error}</p>}
              <Button type="submit" className={login.submit} disabled={!draft.trim()}>
                Check key
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true"><path d="M5 12h14m-5-5 5 5-5 5" /></svg>
              </Button>
              <p className={styles.hint}>{icon("lock", 14)} Your key stays in this tab. It isn&apos;t saved anywhere, and closing the tab forgets it.</p>
            </form>
          </section>
        )}

        {phase === "loading" && (
          <section className={login.card} aria-busy="true">
            <div className={login.loading} role="status"><span />Checking your key...</div>
          </section>
        )}

        {phase === "ready" && data && heldKey && (
          <div className="flex flex-col gap-4">
            <BudgetCard data={data} checkedAt={checkedAt} refreshing={refreshing} onRefresh={() => void check(heldKey, { quiet: true })} onForget={forget} />
            <SetupCard
              data={data}
              baseUrl={baseUrl}
              heldKey={heldKey}
              models={models}
              model={model}
              setModel={setModel}
              tab={tab}
              setTab={setTab}
              os={os}
              setOs={setOs}
              reveal={reveal}
              setReveal={setReveal}
              copied={copied}
              copy={copy}
            />
          </div>
        )}

        <footer className={login.footer}>One endpoint for your AI providers.</footer>
      </div>
    </main>
  );
}

function Callout({ tone, title, children }: { tone: "error" | "warning"; title: string; children: ReactNode }) {
  const t = tone === "error"
    ? { wrap: "bg-red-500/10 border-red-500/20", ic: "text-red-500", name: "error" }
    : { wrap: "bg-amber-500/10 border-amber-500/20", ic: "text-amber-600 dark:text-amber-400", name: "warning" };
  return (
    <div className={`flex items-start gap-3 rounded-[10px] border px-3 py-2.5 ${t.wrap}`} role={tone === "error" ? "alert" : "status"}>
      {icon(t.name, 18, `${t.ic} mt-0.5`)}
      <div className="min-w-0">
        <p className="text-sm font-semibold text-text-main">{title}</p>
        <p className="text-xs text-text-muted mt-0.5 leading-relaxed">{children}</p>
      </div>
    </div>
  );
}

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="p-3 rounded-[10px] bg-bg border border-border-subtle min-w-0">
      <p className="text-xs text-text-muted">{label}</p>
      <p className="mt-1 text-sm font-semibold text-text-main tabular-nums truncate">{value}</p>
      {sub && <p className="text-xs text-text-muted truncate" title={sub}>{sub}</p>}
    </div>
  );
}

function BudgetBar({ fraction }: { fraction: number }) {
  const filled = Math.min(1, Math.max(0, fraction || 0));
  const tone = fraction >= 1 ? "bg-red-500" : fraction >= LOW_AT ? "bg-amber-500" : "bg-primary";
  return (
    <div className="mt-4 h-4 overflow-hidden rounded-full bg-surface-2" role="progressbar" aria-label="Budget spent" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(filled * 100)}>
      <div className={`h-full rounded-full ${tone} ${styles.fill}`} style={{ width: `${filled * 100}%` }} />
    </div>
  );
}

function BudgetCard({ data: d, checkedAt, refreshing, onRefresh, onForget }: {
  data: KeyData; checkedAt: string | null; refreshing: boolean; onRefresh: () => void; onForget: () => void;
}) {
  const hv = d.holder_view || { budget: LEGACY_KEY_VIEW.budget, hidden: LEGACY_KEY_VIEW.hide };
  const view = hv.budget;
  const shows = (part: HolderPart) => !hv.hidden.includes(part);
  const blocked = d.expired || d.is_active === false;
  // Dollars: budgetState over the dollar fields. Percent and status get no
  // dollars from the server, only limit_used_fraction and/or budget_status;
  // hidden gets only budget_exhausted (a refused request says that much anyway).
  const b = view === "dollars" ? budgetState({ spentUsd: d.usage, budgetUsd: d.limit }) : null;
  const status: BudgetStatus | "hidden" = b
    ? (b.budgetUsd === null ? "uncapped" : b.exhausted ? "exhausted" : b.fraction >= LOW_AT ? "low" : "ok")
    : view === "hidden" ? (d.budget_exhausted ? "exhausted" : "hidden") : (d.budget_status || "ok");
  const fraction = b ? b.fraction : view === "percent" ? d.limit_used_fraction ?? null : null;
  const pctUsed = fraction === null ? null : Math.round(Math.min(1, fraction) * 100);
  const since = d.usage_reset_at
    ? `Counting since ${fmtDate(d.usage_reset_at)}, when the owner last reset it.`
    : "This budget doesn't reset on a schedule.";

  let alert: ReactNode = null;
  if (d.expired) {
    alert = <Callout tone="error" title="This key has expired">{d.expires_at ? `It stopped working on ${fmtDate(d.expires_at)}. ` : ""}Ask whoever gave it to you for a new one or a later expiry date.</Callout>;
  } else if (d.is_active === false) {
    alert = <Callout tone="warning" title="This key is paused">Its owner turned it off. Requests are refused until they turn it back on.</Callout>;
  } else if (status === "exhausted") {
    alert = <Callout tone="error" title="This key's budget is used up">New requests are refused. Ask whoever gave you the key to raise its budget or reset its spend. Nothing to reinstall: the same key starts working again.</Callout>;
  } else if (status === "low" && partApplies("low_warning", view) && shows("low_warning")) {
    const left = b ? `Only ${fmtUsdExact(b.remainingUsd)} left.` : `Only ${100 - (pctUsed ?? 0)}% left.`;
    alert = <Callout tone="warning" title="Running low">{left} If you need more, ask the key&apos;s owner to raise the budget before it runs out.</Callout>;
  }

  const usedTone = status === "exhausted" ? "font-medium text-red-500" : status === "low" ? "font-medium text-amber-600 dark:text-amber-400" : "text-text-muted";
  const bigNumber = "text-[44px] leading-none font-semibold tracking-tight";
  let big: ReactNode = null;
  if (view === "hidden") {
    big = null;
  } else if (status === "uncapped") {
    big = b ? (
      <>
        <p className="text-sm text-text-muted">Spent so far</p>
        <p className={`mt-1 ${bigNumber} tabular-nums text-text-main`}>{fmtUsdExact(b.spentUsd)}</p>
        <p className="mt-3 text-xs text-text-muted">This key has no budget, so spend isn&apos;t capped. Its owner can still pause it or set one.</p>
      </>
    ) : (
      <>
        <p className="text-sm text-text-muted">Budget</p>
        <p className={`mt-1 ${bigNumber} text-text-main`}>No cap</p>
        <p className="mt-3 text-xs text-text-muted">This key has no budget. Its owner can still pause it or set one.</p>
      </>
    );
  } else if (view === "status") {
    const word = { ok: "Plenty left", low: "Running low", exhausted: "Used up" }[status as "ok" | "low" | "exhausted"];
    const tone = { ok: "text-text-main", low: "text-amber-600 dark:text-amber-400", exhausted: "text-red-500" }[status as "ok" | "low" | "exhausted"];
    big = (
      <>
        <p className="text-sm text-text-muted">Budget</p>
        <p className={`mt-1 ${bigNumber} ${tone}`}>{word}</p>
        <p className="mt-3 text-xs text-text-muted">{status === "low" ? "If you need more, ask the key's owner to raise the budget before it runs out. " : ""}{since}</p>
      </>
    );
  } else {
    const headTone = status === "exhausted" ? "text-red-500" : "text-text-main";
    big = (
      <>
        <div className="flex items-end justify-between gap-4 flex-wrap">
          <div className="min-w-0">
            <p className="text-sm text-text-muted">Budget left</p>
            <p className="mt-1 tabular-nums leading-none">
              {b ? (
                <>
                  <span className={`text-[44px] font-semibold tracking-tight ${headTone}`}>{fmtUsdExact(b.remainingUsd)}</span>
                  <span className="text-base text-text-muted whitespace-nowrap"> of {fmtUsdExact(b.budgetUsd)}</span>
                </>
              ) : (
                <>
                  <span className={`text-[44px] font-semibold tracking-tight ${headTone}`}>{Math.max(0, 100 - (pctUsed ?? 0))}%</span>
                  <span className="text-base text-text-muted whitespace-nowrap"> of the budget</span>
                </>
              )}
            </p>
          </div>
          <p className={`text-sm tabular-nums ${usedTone}`}>{pctUsed}% used</p>
        </div>
        <BudgetBar fraction={fraction ?? 0} />
        <div className="mt-2 flex items-baseline justify-between gap-3 text-xs tabular-nums text-text-muted flex-wrap">
          {b && <span><span className="font-semibold text-text-main">{fmtUsdExact(b.spentUsd)}</span> spent</span>}
          <span>{since}</span>
        </div>
      </>
    );
  }

  const allowed = d.allowed_models || [];
  const expires = d.expires_at ? (d.expired ? `Expired ${fmtDate(d.expires_at)}` : fmtDate(d.expires_at)) : "Never";
  // Each tile only when the server sent its field (hidden parts are dropped there).
  const tiles = [
    "requests" in d && <Tile key="requests" label="Requests" value={fmtCount(d.requests)} />,
    "last_used_at" in d && <Tile key="last" label="Last used" value={fmtRelative(d.last_used_at)} />,
    "expires_at" in d && <Tile key="expires" label="Expires" value={expires} />,
    shows("models") && <Tile key="models" label="Models" value={allowed.length ? (allowed.length === 1 ? allowed[0] : `${allowed.length} models`) : "All models"} sub={allowed.length ? allowed.join(", ") : undefined} />,
  ].filter(Boolean);
  const cols = ({ 1: "grid-cols-1", 2: "grid-cols-2", 3: "grid-cols-2 sm:grid-cols-3", 4: "grid-cols-2 sm:grid-cols-4" } as Record<number, string>)[tiles.length];
  const counting = view === "dollars" || view === "percent";

  return (
    <section className={`${login.card} ${styles.card}`} aria-labelledby="kh-key-name">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h1 id="kh-key-name" className="text-lg font-semibold text-text-main truncate">{"name" in d ? d.name || "Unnamed key" : "Your key"}</h1>
            {d.is_active === false ? <Badge variant="warning" dot>Paused</Badge>
              : d.expired ? <Badge variant="error" dot>Expired</Badge>
                : status === "exhausted" ? <Badge variant="error" dot>Budget used up</Badge>
                  : <Badge variant="success" dot>Active</Badge>}
          </div>
          <code className="text-xs text-text-muted font-mono">{d.label}</code>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button type="button" onClick={onRefresh} title="Refresh" aria-label="Refresh" className="p-2 hover:bg-black/5 dark:hover:bg-white/5 rounded text-text-muted hover:text-primary transition-colors">
            {icon("refresh", 18, refreshing ? "animate-spin" : "")}
          </button>
          <Button variant="ghost" size="sm" onClick={onForget}>
            {icon("logout", 14)}<span className="hidden sm:inline">Use another key</span><span className="sm:hidden">Forget</span>
          </Button>
        </div>
      </div>
      {alert && <div className="mt-5">{alert}</div>}
      {big && <div className={`mt-6 ${blocked ? "opacity-60" : ""}`}>{big}</div>}
      {tiles.length > 0 && <div className={`mt-6 grid ${cols} gap-2`}>{tiles}</div>}
      <p className="mt-3 text-[11px] text-text-muted">Checked {checkedAt ? fmtRelative(checkedAt) : "just now"}. {counting ? "Spend updates when each request finishes." : ""}</p>
    </section>
  );
}

interface SetupProps {
  data: KeyData;
  baseUrl: string;
  heldKey: string;
  models: string[];
  model: string;
  setModel: (m: string) => void;
  tab: Tab;
  setTab: (t: Tab) => void;
  os: Os;
  setOs: (o: Os) => void;
  reveal: boolean;
  setReveal: (r: boolean) => void;
  copied: string | null;
  copy: (text: string, id?: string) => void;
}

type Copy = (text: string, id?: string) => void;

// ManualConfigModal.js: filename + ghost Copy button + <pre>. Copy always takes the full key.
function CodeBlock({ id, title, text, real, copied, copy }: { id: string; title: string; text: string; real?: string; copied: string | null; copy: Copy }) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium text-text-main min-w-0 truncate">{title}</span>
        <Button variant="ghost" size="sm" onClick={() => copy(real ?? text, id)}>
          {icon(copied === id ? "check" : "content_copy", 14, "mr-1")}{copied === id ? "Copied!" : "Copy"}
        </Button>
      </div>
      <pre className="px-3 py-2 bg-black/5 dark:bg-white/5 rounded font-mono text-xs overflow-x-auto whitespace-pre max-h-60 overflow-y-auto border border-border">{text}</pre>
    </div>
  );
}

// EndpointRow.js: label chip + read-only input + copy.
function ValueRow({ id, label, text, real, copied, copy }: { id: string; label: string; text: string; real: string; copied: string | null; copy: Copy }) {
  return (
    <div className="flex items-center gap-2">
      <span className="text-xs font-mono px-1.5 py-0.5 rounded shrink-0 min-w-[72px] sm:min-w-[88px] text-center bg-surface-2 text-text-muted">{label}</span>
      <input readOnly value={text} aria-label={label} className="min-w-0 flex-1 w-full py-2.5 px-3 text-text-main bg-surface-2 rounded-[10px] border border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500/30 focus:border-brand-500/40 text-[16px] sm:text-sm font-mono" />
      <button type="button" onClick={() => copy(real, id)} title="Copy" aria-label={`Copy ${label}`} className="p-2 hover:bg-black/5 dark:hover:bg-white/5 rounded text-text-muted hover:text-primary transition-colors shrink-0">
        {icon(copied === id ? "check" : "content_copy", 18)}
      </button>
    </div>
  );
}

// Select.js
function ModelSelect({ models, model, setModel }: { models: string[]; model: string; setModel: (m: string) => void }) {
  return (
    <div className="relative flex-1 min-w-0">
      <select value={model} onChange={(e) => setModel(e.target.value)} aria-label="Model" className="w-full py-2.5 px-3 pr-10 text-text-main bg-surface-2 border border-transparent rounded-[10px] appearance-none focus:outline-none focus:ring-2 focus:ring-brand-500/30 focus:border-brand-500/40 transition-all duration-150 text-[16px] sm:text-sm">
        {models.length === 0 && <option value="">No models available</option>}
        {models.map((m) => <option key={m} value={m}>{m}</option>)}
      </select>
      <div className="absolute inset-y-0 right-0 flex items-center pr-3 pointer-events-none text-text-muted">{icon("expand_more", 20)}</div>
    </div>
  );
}

function OsSwitch({ os, setOs }: { os: Os; setOs: (o: Os) => void }) {
  return <div><SegmentedControl size="sm" value={os} onChange={(v) => setOs(v as Os)} options={[{ value: "unix", label: "macOS / Linux" }, { value: "windows", label: "Windows" }]} /></div>;
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="size-6 shrink-0 rounded-full bg-primary/10 text-primary text-xs font-semibold grid place-items-center tabular-nums">{n}</span>
      <div className="min-w-0 flex-1 flex flex-col gap-3"><p className="text-sm font-medium text-text-main pt-0.5">{title}</p>{children}</div>
    </li>
  );
}

function SetupCard(p: SetupProps) {
  const { data, baseUrl, heldKey, models, model, setModel, tab, setTab, os, setOs, reveal, setReveal, copied, copy } = p;
  const shown = reveal ? heldKey : maskForDisplay(heldKey);
  const modelEnv = claudeModelEnv(data.allowed_models, models);
  const pinned = Object.keys(modelEnv).length > 0;
  const windows = os === "windows";
  const cp = { copied, copy };

  const install = windows ? "irm https://claude.ai/install.ps1 | iex" : "curl -fsSL https://claude.ai/install.sh | bash";
  let body: ReactNode;
  if (tab === "claude") {
    body = (
      <>
        <ol className="flex flex-col gap-6">
          <Step n={1} title="Install Claude Code">
            <OsSwitch os={os} setOs={setOs} />
            <CodeBlock {...cp} id="cc-install" title={windows ? "PowerShell" : "Terminal"} text={install} />
            <Muted>Already installed? Skip this step.</Muted>
          </Step>
          <Step n={2} title="Point it at 10router">
            <CodeBlock {...cp} id="cc-settings" title={windows ? "%USERPROFILE%\\.claude\\settings.json" : "~/.claude/settings.json"} text={claudeSettings(baseUrl, shown, modelEnv)} real={claudeSettings(baseUrl, heldKey, modelEnv)} />
            <Muted>
              Create the file if it doesn&apos;t exist. If it does, add these lines to its <Code>&quot;env&quot;</Code> block and keep the rest.
              {pinned && <> Your key can only use {data.allowed_models!.map((m, i) => <span key={m}>{i ? (i === data.allowed_models!.length - 1 ? " and " : ", ") : ""}<Code>{m}</Code></span>)}, so the model lines point Claude Code&apos;s opus, sonnet and haiku slots at those.</>}
            </Muted>
          </Step>
          <Step n={3} title="Start it">
            <CodeBlock {...cp} id="cc-run" title="Terminal" text="claude" />
            <Muted>Inside Claude Code, <Code>/status</Code> shows <Code>{baseUrl.replace(/^https?:\/\//, "")}</Code> as the base URL. If it asks you to log in, the settings file wasn&apos;t read: check its path and JSON.</Muted>
          </Step>
        </ol>
        <details className="mt-6">
          <summary className="text-xs text-text-muted cursor-pointer hover:text-text-main select-none">Just for one terminal session instead</summary>
          <div className="mt-3"><CodeBlock {...cp} id="cc-env" title={windows ? "PowerShell" : "Terminal"} text={claudeShell(baseUrl, shown, modelEnv, os)} real={claudeShell(baseUrl, heldKey, modelEnv, os)} /></div>
        </details>
      </>
    );
  } else if (tab === "codex") {
    body = (
      <ol className="flex flex-col gap-6">
        <Step n={1} title="Install Codex">
          <CodeBlock {...cp} id="cx-install" title="Terminal" text="npm install -g @openai/codex" />
          <Muted>Needs Node.js 18 or newer.</Muted>
        </Step>
        <Step n={2} title="Pick a model">
          <ModelSelect models={models} model={model} setModel={setModel} />
          <Muted>Only models this key may use are listed.</Muted>
        </Step>
        <Step n={3} title="Add 10router to Codex's config">
          <CodeBlock {...cp} id="cx-config" title={windows ? "%USERPROFILE%\\.codex\\config.toml" : "~/.codex/config.toml"} text={codexConfig(baseUrl, shown, model)} real={codexConfig(baseUrl, heldKey, model)} />
          <Muted>If the file already sets <Code>model</Code> or <Code>model_provider</Code>, replace those two lines.</Muted>
        </Step>
        <Step n={4} title="Start it">
          <CodeBlock {...cp} id="cx-run" title="Terminal" text="codex" />
        </Step>
      </ol>
    );
  } else {
    body = (
      <div className="flex flex-col gap-6">
        <Muted>Any app that takes an OpenAI-compatible base URL and API key works: Cursor, Cline, Continue, OpenCode, or your own code.</Muted>
        <div className="flex flex-col gap-2">
          <ValueRow {...cp} id="oa-url" label="Base URL" text={baseUrl} real={baseUrl} />
          <ValueRow {...cp} id="oa-key" label="API key" text={shown} real={heldKey} />
          <div className="flex items-center gap-2">
            <span className="text-xs font-mono px-1.5 py-0.5 rounded shrink-0 min-w-[72px] sm:min-w-[88px] text-center bg-surface-2 text-text-muted">Model</span>
            <ModelSelect models={models} model={model} setModel={setModel} />
            <span className="w-[34px] shrink-0" />
          </div>
        </div>
        <div className="flex flex-col gap-3">
          <OsSwitch os={os} setOs={setOs} />
          <CodeBlock {...cp} id="oa-env" title="Environment variables (OpenAI SDKs read these)" text={openaiEnv(baseUrl, shown, os)} real={openaiEnv(baseUrl, heldKey, os)} />
          <CodeBlock {...cp} id="oa-curl" title="Try a request" text={openaiCurl(baseUrl, model)} />
          <CodeBlock {...cp} id="oa-balance" title="Check this page's numbers from a terminal" text={balanceCurl(baseUrl)} />
        </div>
      </div>
    );
  }

  return (
    <section className={`${login.card} ${styles.card}`} aria-labelledby="kh-setup">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h2 id="kh-setup" className="text-base font-semibold text-text-main">Set up your tools</h2>
        <button type="button" onClick={() => setReveal(!reveal)} className="p-1 hover:bg-black/5 dark:hover:bg-white/5 rounded text-text-muted hover:text-primary transition-all inline-flex items-center gap-1 text-xs">
          {icon(reveal ? "visibility_off" : "visibility", 14)}{reveal ? "Hide key" : "Show key"}
        </button>
      </div>
      <p className="mt-1 text-xs text-text-muted">Copy buttons always include your full key.</p>
      <div className="mt-4">
        <SegmentedControl value={tab} onChange={(v) => setTab(v as Tab)} options={[{ value: "claude", label: "Claude Code" }, { value: "codex", label: "Codex" }, { value: "openai", label: "Other apps" }]} />
      </div>
      <div className="mt-5">{body}</div>
    </section>
  );
}
