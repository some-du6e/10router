"use client";

import { useState, useEffect, useMemo, useCallback } from "react";
import Link from "next/link";
import ProviderIcon from "@/shared/components/ProviderIcon";
import { AI_PROVIDERS, isOpenAICompatibleProvider, isAnthropicCompatibleProvider } from "@/shared/constants/providers";
import { parseQuotaData } from "./usage/components/ProviderLimits/utils";
import usePrivacyStore from "@/store/privacyStore";

function formatNumber(n) {
  return Number(n || 0).toLocaleString("en-US");
}

function formatCost(n) {
  const val = Number(n || 0);
  if (val === 0) return "$0.00";
  if (val < 0.01) return `$${val.toFixed(4)}`;
  return `$${val.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatTime(ts) {
  if (!ts) return "—";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function formatLatency(latency) {
  const raw = latency && typeof latency === "object" ? (latency.total ?? latency.ttft) : latency;
  if (raw === undefined || raw === null || Number.isNaN(Number(raw))) return "—";
  const num = Number(raw);
  if (num < 1000) return `${Math.round(num)}ms`;
  return `${(num / 1000).toFixed(2)}s`;
}

function getRequestTokens(r) {
  const t = r?.tokens;
  if (t && typeof t === "object") {
    if (typeof t.total === "number" && t.total > 0) return t.total;
    if (typeof t.total_tokens === "number" && t.total_tokens > 0) return t.total_tokens;
    const input =
      (t.prompt_tokens || t.input_tokens || 0) +
      (t.cached_tokens || t.cache_read_input_tokens || 0) +
      (t.cache_creation_input_tokens || 0);
    const output = t.completion_tokens || t.output_tokens || 0;
    if (input + output > 0) return input + output;
  }
  return (r?.promptTokens || 0) + (r?.completionTokens || 0);
}

function getRequestStatus(r) {
  const raw = r?.status;
  if (typeof raw === "number") {
    const ok = raw >= 200 && raw < 300;
    return { ok, label: ok ? `${raw} OK` : `${raw} Error` };
  }
  if (typeof raw === "string") {
    const num = Number(raw);
    if (!Number.isNaN(num) && raw.trim() !== "") {
      const ok = num >= 200 && num < 300;
      return { ok, label: ok ? `${num} OK` : `${num} Error` };
    }
    const lower = raw.toLowerCase();
    const ok = lower === "success" || lower === "ok" || lower === "completed";
    return { ok, label: ok ? "200 OK" : raw };
  }
  return { ok: true, label: "200 OK" };
}

function extractQuotaUsage(provider, quotaData) {
  const parsed = parseQuotaData(provider, quotaData);
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  let best = null;
  for (const q of parsed) {
    if (q.unlimited) continue;
    let usedPct = null;
    if (typeof q.remainingPercentage === "number") {
      usedPct = 100 - q.remainingPercentage;
    } else if (typeof q.used === "number" && typeof q.total === "number" && q.total > 0) {
      usedPct = (q.used / q.total) * 100;
    }
    if (usedPct !== null) {
      const clamped = Math.max(0, Math.min(100, Math.round(usedPct)));
      if (!best || clamped > best.used) {
        best = { used: clamped, reset: q.resetAt || null, windowName: q.name || null };
      }
    }
  }
  return best;
}

function formatResetTime(reset) {
  if (!reset) return null;
  const d = new Date(reset);
  if (Number.isNaN(d.getTime())) return String(reset);
  const diffMs = d.getTime() - Date.now();
  if (diffMs <= 0) return "Resetting soon";
  const mins = Math.round(diffMs / 60000);
  if (mins < 60) return `Resets in ${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs >= 24) {
    const days = Math.floor(hrs / 24);
    const remHrs = hrs % 24;
    return remHrs > 0 ? `Resets in ${days}d ${remHrs}h` : `Resets in ${days}d`;
  }
  return remMins > 0 ? `Resets in ${hrs}h ${remMins}m` : `Resets in ${hrs}h`;
}

function getProviderInitials(name) {
  const words = String(name || "?").trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return String(name || "?").trim().slice(0, 2).toUpperCase();
}

function buildChartPaths(buckets) {
  const width = 590;
  const height = 150;
  const padTop = 10;
  const padBottom = 148;
  const usableHeight = padBottom - padTop;

  if (!buckets || buckets.length === 0) {
    return { line: `M0 ${padBottom} L${width} ${padBottom}`, area: "", maxVal: 0 };
  }

  const values = buckets.map((b) => Number(b.tokens || 0));
  const rawMax = Math.max(...values, 0);
  const maxVal = rawMax > 0 ? rawMax : 100;

  const step = buckets.length > 1 ? width / (buckets.length - 1) : width;
  const points = values.map((v, i) => {
    const x = Math.round(i * step * 10) / 10;
    const y = Math.round((padBottom - (v / maxVal) * usableHeight) * 10) / 10;
    return [x, y];
  });

  const line = points.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x} ${y}`).join(" ");
  const area = `${line} L${width} ${height} L0 ${height} Z`;
  return { line, area, maxVal: rawMax };
}

function formatAxisVal(n) {
  if (!n || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(Math.round(n));
}

export default function OverviewPageClient() {
  const blurEmails = usePrivacyStore((s) => s.blurEmails);

  const [period, setPeriod] = useState("today");
  const [stats, setStats] = useState(null);
  const [chartBuckets, setChartBuckets] = useState([]);
  const [connections, setConnections] = useState([]);
  const [requests, setRequests] = useState([]);
  const [quotas, setQuotas] = useState([]);
  const [loading, setLoading] = useState(true);
  const [requestSearch, setRequestSearch] = useState("");
  const [requestFilter, setRequestFilter] = useState("all");
  const [selectedRequest, setSelectedRequest] = useState(null);

  const fetchOverviewData = useCallback(async (selectedPeriod) => {
    setLoading(true);
    try {
      const [statsRes, chartRes, providersRes, reqRes] = await Promise.all([
        fetch(`/api/usage/stats?period=${selectedPeriod}`, { cache: "no-store" }),
        fetch(`/api/usage/chart?period=${selectedPeriod}`, { cache: "no-store" }),
        fetch("/api/providers", { cache: "no-store" }),
        fetch("/api/usage/request-details?page=1&pageSize=12", { cache: "no-store" }),
      ]);

      const [statsData, chartData, providersData, reqData] = await Promise.all([
        statsRes.ok ? statsRes.json() : null,
        chartRes.ok ? chartRes.json() : [],
        providersRes.ok ? providersRes.json() : { connections: [] },
        reqRes.ok ? reqRes.json() : { details: [] },
      ]);

      setStats(statsData);
      setChartBuckets(Array.isArray(chartData) ? chartData : []);
      const connList = providersData?.connections || [];
      setConnections(connList);
      setRequests(reqData?.details || reqData?.items || []);

      // Fetch quota for up to 4 distinct active OAuth providers
      const seenProviders = new Set();
      const oauthConns = [];
      for (const c of connList) {
        if (c.isActive === false || c.authType !== "oauth") continue;
        if (seenProviders.has(c.provider)) continue;
        seenProviders.add(c.provider);
        oauthConns.push(c);
        if (oauthConns.length >= 4) break;
      }

      if (oauthConns.length > 0) {
        const quotaResults = await Promise.all(
          oauthConns.map(async (conn) => {
            try {
              const res = await fetch(`/api/usage/${conn.id}`, { cache: "no-store" });
              if (!res.ok) return null;
              const data = await res.json();
              const parsed = extractQuotaUsage(conn.provider, data);
              if (!parsed) return null;
              const providerInfo = AI_PROVIDERS[conn.provider];
              return {
                id: conn.id,
                provider: conn.provider,
                name: providerInfo?.name || conn.name || conn.provider,
                account: conn.name || conn.email || "",
                used: parsed.used,
                windowName: parsed.windowName,
                reset: formatResetTime(parsed.reset),
              };
            } catch {
              return null;
            }
          })
        );
        setQuotas(quotaResults.filter(Boolean));
      } else {
        setQuotas([]);
      }
    } catch (err) {
      console.error("[Overview] Failed to load overview data:", err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchOverviewData(period);
  }, [period, fetchOverviewData]);

  // Group connections by provider
  const groupedProviders = useMemo(() => {
    const map = new Map();
    for (const c of connections) {
      if (c.isActive === false) continue;
      const key = c.provider;
      if (!map.has(key)) {
        const info = AI_PROVIDERS[key];
        map.set(key, {
          id: key,
          name: info?.name || c.name || key,
          accounts: 0,
          authTypes: new Set(),
        });
      }
      const entry = map.get(key);
      entry.accounts += 1;
      if (c.authType) entry.authTypes.add(c.authType);
    }
    return Array.from(map.values()).sort((a, b) => b.accounts - a.accounts);
  }, [connections]);

  const activeAccountCount = useMemo(
    () => connections.filter((c) => c.isActive !== false).length,
    [connections]
  );

  const providerNameMap = useMemo(() => {
    const map = {};
    for (const c of connections) {
      if (c.provider && !map[c.provider]) {
        const info = AI_PROVIDERS[c.provider];
        map[c.provider] = info?.name || c.name || c.provider;
      }
    }
    return map;
  }, [connections]);

  const totalRequests = stats?.totalRequests || 0;
  const totalTokens =
    (stats?.totalPromptTokens || 0) + (stats?.totalCompletionTokens || 0);
  const totalCost = stats?.totalCost || 0;

  const { line: chartLine, area: chartArea, maxVal: chartMax } = useMemo(
    () => buildChartPaths(chartBuckets),
    [chartBuckets]
  );

  const chartTimeLabels = useMemo(() => {
    if (!chartBuckets.length) {
      return period === "7d"
        ? ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
        : ["00:00", "04:00", "08:00", "12:00", "16:00", "20:00", "23:00"];
    }
    if (chartBuckets.length <= 7) return chartBuckets.map((b) => b.label);
    const step = Math.max(1, Math.floor((chartBuckets.length - 1) / 6));
    const labels = [];
    for (let i = 0; i < chartBuckets.length; i += step) {
      labels.push(chartBuckets[i].label);
    }
    if (labels.length < 7 && chartBuckets.length > 1) {
      labels.push(chartBuckets[chartBuckets.length - 1].label);
    }
    return labels.slice(0, 7);
  }, [chartBuckets, period]);

  const filteredRequests = useMemo(() => {
    const q = requestSearch.trim().toLowerCase();
    return requests.filter((r) => {
      const { ok } = getRequestStatus(r);
      if (requestFilter === "ok" && !ok) return false;
      if (requestFilter === "error" && ok) return false;
      if (!q) return true;
      const haystack = `${r.model || ""} ${r.provider || ""} ${r.status || ""}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [requests, requestSearch, requestFilter]);

  return (
    <div className="flex flex-col gap-6 pb-8">
      {/* Compact Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="relative inline-flex items-center">
          <label htmlFor="overview-period" className="sr-only">
            Activity period
          </label>
          <select
            id="overview-period"
            value={period}
            onChange={(e) => setPeriod(e.target.value)}
            className="appearance-none rounded-lg border border-border-subtle bg-surface pl-3.5 pr-9 py-2 text-sm font-medium text-text-main shadow-xs transition-colors hover:border-border-default focus:border-brand-500 focus:outline-none cursor-pointer"
          >
            <option value="today">Today</option>
            <option value="7d">Last 7 days</option>
          </select>
          <span
            className="material-symbols-outlined pointer-events-none absolute right-2.5 text-[18px] text-text-muted"
            aria-hidden="true"
          >
            expand_more
          </span>
        </div>

        <Link
          href="/dashboard/providers"
          className="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-3.5 py-2 text-sm font-medium text-white shadow-xs transition-colors hover:bg-brand-500"
        >
          <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
            add
          </span>
          Connect provider
        </Link>
      </div>

      {/* 4 Metric Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {/* Requests */}
        <div className="rounded-xl border border-border-subtle bg-surface p-4 flex flex-col gap-2">
          <div className="flex items-center justify-between text-xs font-medium text-text-muted">
            <span>Requests</span>
            <span className="material-symbols-outlined text-[18px] text-text-muted" aria-hidden="true">
              bar_chart
            </span>
          </div>
          <div className="text-2xl font-semibold tracking-tight text-text-main tabular-nums">
            {loading && !stats ? "—" : formatNumber(totalRequests)}
          </div>
          <div className="text-xs text-text-muted">
            {period === "7d" ? "Last 7 days" : "Today"} across all providers
          </div>
        </div>

        {/* Tokens */}
        <div className="rounded-xl border border-border-subtle bg-surface p-4 flex flex-col gap-2">
          <div className="flex items-center justify-between text-xs font-medium text-text-muted">
            <span>Tokens</span>
            <span className="material-symbols-outlined text-[18px] text-text-muted" aria-hidden="true">
              token
            </span>
          </div>
          <div className="text-2xl font-semibold tracking-tight text-text-main tabular-nums truncate" title={formatNumber(totalTokens)}>
            {loading && !stats ? "—" : formatNumber(totalTokens)}
          </div>
          <div className="text-xs text-text-muted">Input + output</div>
        </div>

        {/* Connected accounts */}
        <div className="rounded-xl border border-border-subtle bg-surface p-4 flex flex-col gap-2">
          <div className="flex items-center justify-between text-xs font-medium text-text-muted">
            <span>Connected accounts</span>
            <span className="material-symbols-outlined text-[18px] text-text-muted" aria-hidden="true">
              dns
            </span>
          </div>
          <div className="text-2xl font-semibold tracking-tight text-text-main tabular-nums">
            {loading && connections.length === 0 ? "—" : formatNumber(activeAccountCount)}
          </div>
          <div className="text-xs text-text-muted">
            across {groupedProviders.length}{" "}
            {groupedProviders.length === 1 ? "provider" : "providers"}
          </div>
        </div>

        {/* API value */}
        <div className="rounded-xl border border-brand-500/30 bg-brand-500/5 p-4 flex flex-col gap-2">
          <div className="flex items-center justify-between text-xs font-medium text-brand-400">
            <span>API value</span>
            <span className="material-symbols-outlined text-[18px] text-brand-400" aria-hidden="true">
              payments
            </span>
          </div>
          <div className="text-2xl font-semibold tracking-tight text-text-main tabular-nums">
            {loading && !stats ? "—" : formatCost(totalCost)}
          </div>
          <div className="text-xs text-text-muted">Estimated at API rates</div>
        </div>
      </div>

      {/* Main 2:1 Grid: Request Activity Chart + Provider Quotas */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {/* Request Activity Chart */}
        <section className="lg:col-span-2 rounded-xl border border-border-subtle bg-surface p-5 flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-text-main">Token activity</h2>
              <p className="text-xs text-text-muted">
                {period === "7d" ? "Last 7 days" : "Today"} across all connected providers
              </p>
            </div>
            <div className="flex items-center gap-3 text-xs text-text-muted">
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-brand-500" />
                Tokens
              </span>
            </div>
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex items-stretch gap-3 h-[160px]">
              <div className="flex flex-col justify-between text-[11px] text-text-muted tabular-nums py-1 min-w-[36px] text-right">
                <span>{formatAxisVal(chartMax)}</span>
                <span>{formatAxisVal(chartMax * 0.66)}</span>
                <span>{formatAxisVal(chartMax * 0.33)}</span>
                <span>0</span>
              </div>
              <div className="flex-1 flex items-end gap-1.5 border-b border-border-subtle pb-0.5 pt-2">
                {(chartBuckets.length > 0 ? chartBuckets : Array.from({ length: period === "7d" ? 7 : 24 }, () => ({ label: "", tokens: 0, cost: 0 }))).map((b, idx) => {
                  const val = Number(b.tokens || 0);
                  const pct = chartMax > 0 ? Math.max(val > 0 ? 4 : 0, Math.round((val / chartMax) * 100)) : 0;
                  return (
                    <div
                      key={`${b.label}-${idx}`}
                      className="group relative flex-1 h-full flex items-end justify-center"
                    >
                      <div
                        className="w-full max-w-[26px] rounded-t-sm bg-brand-500/80 transition-colors group-hover:bg-brand-500"
                        style={{ height: `${pct}%`, minHeight: val > 0 ? "4px" : "2px", opacity: val > 0 ? 1 : 0.15 }}
                      />
                      {b.label ? (
                        <div className="pointer-events-none absolute -top-8 left-1/2 -translate-x-1/2 hidden group-hover:block whitespace-nowrap rounded-md border border-border-subtle bg-surface px-2 py-1 text-[11px] font-mono text-text-main shadow-md z-10">
                          {b.label} · {formatAxisVal(val)} tok
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
            <div className="flex items-center justify-between pl-12 text-[11px] text-text-muted tabular-nums">
              {chartTimeLabels.map((lbl, idx) => (
                <span key={`${lbl}-${idx}`}>{lbl}</span>
              ))}
            </div>
          </div>
        </section>

        {/* Provider Quotas */}
        <section className="rounded-xl border border-border-subtle bg-surface p-5 flex flex-col justify-between gap-4">
          <div className="flex flex-col gap-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-[18px] text-text-muted" aria-hidden="true">
                  data_usage
                </span>
                <h2 className="text-sm font-semibold text-text-main">Provider quotas</h2>
              </div>
              <Link
                href="/dashboard/quota"
                className="inline-flex items-center gap-1 text-xs font-medium text-brand-400 hover:text-brand-300 transition-colors"
              >
                Tracker
                <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                  arrow_forward
                </span>
              </Link>
            </div>

            {quotas.length > 0 ? (
              <div className="flex flex-col gap-3.5">
                {quotas.map((q) => {
                  const isWarn = q.used >= 80;
                  return (
                    <div key={q.id} className="flex flex-col gap-1.5">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="inline-flex items-center gap-2 font-medium text-text-main min-w-0">
                          <ProviderIcon providerId={q.provider} size={18} />
                          <span className="truncate">{q.name}</span>
                        </span>
                        <span className="tabular-nums text-text-muted shrink-0">
                          {q.used}% used
                        </span>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-border-subtle overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all ${
                            isWarn ? "bg-amber-500" : "bg-brand-500"
                          }`}
                          style={{ width: `${q.used}%` }}
                        />
                      </div>
                      <div className="flex items-center justify-between text-[11px] text-text-muted">
                        <span className="truncate">
                          {q.reset || (q.windowName ? `${q.windowName} window` : "Active window")}
                        </span>
                        <span className={isWarn ? "text-amber-500 font-medium shrink-0 ml-2" : "shrink-0 ml-2"}>
                          {100 - q.used}% left
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center py-8 text-center gap-2">
                <span className="material-symbols-outlined text-[28px] text-text-muted/60" aria-hidden="true">
                  data_usage
                </span>
                <p className="text-xs text-text-muted max-w-[220px]">
                  {loading
                    ? "Checking provider quotas..."
                    : "Connect an OAuth provider to monitor live quota windows here."}
                </p>
              </div>
            )}
          </div>
        </section>
      </div>

      {/* Connected Providers Summary */}
      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-text-main">Connected providers</h2>
          <Link
            href="/dashboard/providers"
            className="inline-flex items-center gap-1 text-xs font-medium text-brand-400 hover:text-brand-300 transition-colors"
          >
            Manage providers
            <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
              arrow_forward
            </span>
          </Link>
        </div>

        {groupedProviders.length > 0 ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {groupedProviders.slice(0, 8).map((p) => {
              const isCustom =
                isOpenAICompatibleProvider(p.id) ||
                isAnthropicCompatibleProvider(p.id) ||
                !AI_PROVIDERS[p.id];
              return (
                <Link
                  key={p.id}
                  href={`/dashboard/providers/${p.id}`}
                  className="group rounded-xl border border-border-subtle bg-surface px-4 py-3.5 flex items-center justify-between gap-3 transition-colors hover:border-brand-500/40"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    {isCustom ? (
                      <span className="inline-flex size-6 items-center justify-center rounded-md bg-bg-subtle border border-border-subtle text-[10px] font-semibold text-text-muted shrink-0">
                        {getProviderInitials(p.name)}
                      </span>
                    ) : (
                      <ProviderIcon providerId={p.id} size={24} />
                    )}
                    <strong className="text-sm font-semibold text-text-main truncate">
                      {p.name}
                    </strong>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-500">
                      <span className="size-1.5 rounded-full bg-emerald-500" />
                      {p.accounts}
                    </span>
                    <span
                      className="material-symbols-outlined text-[16px] text-text-muted transition-transform group-hover:translate-x-0.5"
                      aria-hidden="true"
                    >
                      chevron_right
                    </span>
                  </div>
                </Link>
              );
            })}
          </div>
        ) : (
          <div className="rounded-xl border border-dashed border-border-subtle bg-surface/50 p-6 flex flex-col sm:flex-row items-center justify-between gap-3">
            <div className="text-sm text-text-muted">
              No providers connected yet. Add an OAuth account or API key to start routing requests.
            </div>
            <Link
              href="/dashboard/providers"
              className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-3 py-1.5 text-xs font-medium text-text-main hover:border-brand-500/50 transition-colors shrink-0"
            >
              Add provider
            </Link>
          </div>
        )}
      </section>

      {/* Recent Requests Table */}
      <section className="rounded-xl border border-border-subtle bg-surface overflow-hidden">
        <div className="p-5 flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle">
          <div>
            <h2 className="text-sm font-semibold text-text-main">Recent requests</h2>
            <p className="text-xs text-text-muted">Latest activity through your gateway</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="overview-req-search" className="sr-only">
              Search requests
            </label>
            <input
              id="overview-req-search"
              type="text"
              value={requestSearch}
              onChange={(e) => setRequestSearch(e.target.value)}
              placeholder="Search models..."
              className="rounded-lg border border-border-subtle bg-bg-subtle/40 px-3 py-1.5 text-xs text-text-main placeholder:text-text-muted focus:border-brand-500 focus:outline-none w-44"
            />
            <label htmlFor="overview-req-filter" className="sr-only">
              Filter by status
            </label>
            <select
              id="overview-req-filter"
              value={requestFilter}
              onChange={(e) => setRequestFilter(e.target.value)}
              className="rounded-lg border border-border-subtle bg-bg-subtle/40 px-2.5 py-1.5 text-xs text-text-main focus:border-brand-500 focus:outline-none cursor-pointer"
            >
              <option value="all">All requests</option>
              <option value="ok">Successful</option>
              <option value="error">Errors</option>
            </select>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-border-subtle text-text-muted font-medium">
                <th className="py-3 px-5">Time</th>
                <th className="py-3 px-4">Model</th>
                <th className="py-3 px-4">Provider</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4 text-right">Tokens</th>
                <th className="py-3 px-5 text-right">Latency</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {filteredRequests.length > 0 ? (
                filteredRequests.map((r, idx) => {
                  const { ok: isOk, label: statusLabel } = getRequestStatus(r);
                  const providerLabel = providerNameMap[r.provider] || AI_PROVIDERS[r.provider]?.name || r.provider || "—";
                  const reqTokens = getRequestTokens(r);
                  return (
                    <tr
                      key={r.id || `${r.timestamp}-${idx}`}
                      tabIndex={0}
                      role="button"
                      onClick={() => setSelectedRequest(r)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setSelectedRequest(r);
                        }
                      }}
                      className="cursor-pointer hover:bg-bg-subtle/40 transition-colors"
                    >
                      <td className="py-3 px-5 font-mono text-text-muted whitespace-nowrap">
                        {formatTime(r.timestamp)}
                      </td>
                      <td className="py-3 px-4 font-medium text-text-main whitespace-nowrap">
                        {r.model || "—"}
                      </td>
                      <td className="py-3 px-4 text-text-muted whitespace-nowrap max-w-[200px] truncate" title={providerLabel}>
                        {providerLabel}
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${
                            isOk
                              ? "bg-emerald-500/10 text-emerald-400"
                              : "bg-amber-500/10 text-amber-400"
                          }`}
                        >
                          {statusLabel}
                        </span>
                      </td>
                      <td className="py-3 px-4 font-mono text-text-main text-right whitespace-nowrap">
                        {formatNumber(reqTokens)}
                      </td>
                      <td className="py-3 px-5 font-mono text-text-muted text-right whitespace-nowrap">
                        {formatLatency(r.latency ?? r.duration)}
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={6} className="py-8 px-5 text-center text-text-muted">
                    {loading ? "Loading recent requests..." : "No matching requests yet."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        <div className="px-5 py-3 border-t border-border-subtle flex items-center justify-between text-xs text-text-muted">
          <span>
            {filteredRequests.length}{" "}
            {filteredRequests.length === 1 ? "request" : "requests"}
          </span>
          <Link
            href="/dashboard/usage"
            className="inline-flex items-center gap-1 font-medium text-brand-400 hover:text-brand-300 transition-colors"
          >
            All usage
            <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
              arrow_forward
            </span>
          </Link>
        </div>
      </section>

      {/* Request Detail Modal */}
      {selectedRequest && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
          onClick={() => setSelectedRequest(null)}
        >
          <div
            className="w-full max-w-md rounded-xl border border-border-subtle bg-surface p-5 shadow-xl flex flex-col gap-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-text-main">Request details</h3>
              <button
                type="button"
                onClick={() => setSelectedRequest(null)}
                className="inline-flex size-7 items-center justify-center rounded-lg text-text-muted hover:bg-bg-subtle/50 hover:text-text-main"
                aria-label="Close"
              >
                <span className="material-symbols-outlined text-[18px]">close</span>
              </button>
            </div>
            <div className="grid grid-cols-2 gap-3 text-xs">
              <div className="rounded-lg border border-border-subtle p-2.5">
                <div className="text-text-muted">Time</div>
                <div className="font-mono font-medium text-text-main mt-0.5">
                  {selectedRequest.timestamp ? new Date(selectedRequest.timestamp).toLocaleString() : "—"}
                </div>
              </div>
              <div className="rounded-lg border border-border-subtle p-2.5">
                <div className="text-text-muted">Status</div>
                <div className="font-mono font-medium text-text-main mt-0.5">
                  {getRequestStatus(selectedRequest).label}
                </div>
              </div>
              <div className="rounded-lg border border-border-subtle p-2.5 col-span-2">
                <div className="text-text-muted">Model</div>
                <div className="font-mono font-medium text-text-main mt-0.5 break-all">
                  {selectedRequest.model || "—"}
                </div>
              </div>
              <div className="rounded-lg border border-border-subtle p-2.5 col-span-2">
                <div className="text-text-muted">Provider</div>
                <div className="font-medium text-text-main mt-0.5 break-all">
                  {providerNameMap[selectedRequest.provider] || AI_PROVIDERS[selectedRequest.provider]?.name || selectedRequest.provider || "—"}
                </div>
              </div>
              <div className="rounded-lg border border-border-subtle p-2.5">
                <div className="text-text-muted">Tokens</div>
                <div className="font-mono font-medium text-text-main mt-0.5">
                  {formatNumber(getRequestTokens(selectedRequest))}
                </div>
              </div>
              <div className="rounded-lg border border-border-subtle p-2.5">
                <div className="text-text-muted">Latency</div>
                <div className="font-mono font-medium text-text-main mt-0.5">
                  {formatLatency(selectedRequest.latency ?? selectedRequest.duration)}
                </div>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <Link
                href="/dashboard/usage"
                className="rounded-lg border border-border-subtle px-3 py-1.5 text-xs font-medium text-text-main hover:border-brand-500/50 transition-colors"
              >
                Open in Usage
              </Link>
              <button
                type="button"
                onClick={() => setSelectedRequest(null)}
                className="rounded-lg bg-brand-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-brand-500 transition-colors"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
