"use client";

import { useState } from "react";
import LogoMark from "../shared/components/LogoMark.js";
import { VENDORS, rankOf } from "../shared/constants/providerVendors.js";
import { version } from "../../package.json";

const pages = ["Endpoint & Key", "Providers", "Combos", "Usage", "Quota Tracker"];
const icons = ["api", "dns", "layers", "bar_chart", "data_usage"];
const vendors = [...VENDORS, ...[
  ["cursor", "Cursor"], ["cloudflare-ai", "Cloudflare"], ["mistral", "Mistral"], ["deepseek", "DeepSeek"],
].map(([id, name]) => ({ id, name, icon: id, routes: [[id, id === "cursor" ? "OAuth" : "API"]] }))]
  .sort((a, b) => rankOf(a.id) - rankOf(b.id));

const sample = ["claude", "anthropic", "codex", "openai", "grok-cli", "opencode", "github", "kiro", "gemini", "deepseek"];
function auth(id: string) {
  if (["opencode", "edge-tts", "ollama-local"].includes(id)) return "Free";
  if (["claude", "codex", "grok-cli", "cursor", "kiro", "github", "antigravity", "cline", "clinepass"].includes(id)) return "OAuth";
  return "API Key";
}

export default function DashboardDemo() {
  const [page, setPage] = useState(1);
  const [light, setLight] = useState(false);
  const [active, setActive] = useState(sample);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("All");
  const [only, setOnly] = useState(false);
  const [custom, setCustom] = useState<string[]>([]);
  const [detail, setDetail] = useState("");
  const [failed, setFailed] = useState(false);
  const [reverse, setReverse] = useState(false);

  const all = [...custom.map((name, index) => ({
    id: "demo-" + index, name, icon: "", routes: [["demo-" + index, "Custom"]],
  })), ...vendors];
  const selected = all.find(v => v.id === detail);
  const results = all.filter(v =>
    [v.name, ...v.routes.flat()].join(" ").toLowerCase().includes(query.trim().toLowerCase()) &&
    v.routes.some(([id]) => (!only || active.includes(id)) &&
      (filter === "All" || filter === (v.icon ? auth(id) : "Custom"))));
  function navigate(index: number) {
    setPage(index);
    setDetail("");
  }
  function toggle(id: string) {
    setActive(current => current.includes(id) ? current.filter(x => x !== id) : [...current, id]);
  }
  const chain = ["Codex", "Claude Code"];
  if (reverse) chain.reverse();

  return (
    <figure id="demo" aria-label="Interactive dashboard demo">
      <div className={light ? "sandbox daylight" : "sandbox"}>
        <div className="rail">
          <div className="identity"><LogoMark className="brand" />10router</div>
          {pages.map((label, i) => (
            <button key={label} aria-pressed={page === i} onClick={() => navigate(i)}>
              <i>{icons[i]}</i>{label}
            </button>
          ))}
        </div>
        <div className="workspace">
          <div className="toolbar">
            <b><i>{icons[page]}</i>{pages[page]}</b>
            {page === 1 && !detail && <input type="search" aria-label="Search providers" placeholder="Search providers..." value={query} onChange={e => setQuery(e.target.value)} />}
            <button aria-label="Switch demo theme" onClick={() => setLight(!light)}><i>{light ? "dark_mode" : "light_mode"}</i></button>
          </div>
          <div className="canvas">
            {page === 1 && !detail && <>
              <div className="filters">
                {["All", "OAuth", "API Key", "Free", "Custom"].map(f =>
                  <button key={f} aria-pressed={filter === f} onClick={() => setFilter(f)}>{f}</button>)}
                <button aria-pressed={only} onClick={() => setOnly(!only)}><i>link</i>Connected only</button>
                <button className="primary" onClick={() => setDetail("add")}><i>add_link</i>Add endpoint</button>
              </div>
              <div className="vendors">
                {results.map(v => {
                  const count = v.routes.filter(([id]) => active.includes(id)).length;
                  return <button key={v.id} className="vendor" onClick={() => setDetail(v.id)}>
                    <b>{v.icon && <span style={{ backgroundImage: `url(/providers/${v.icon}.png)` }} />}{v.name}</b>
                    <small className={count ? "online" : ""}>{count ? `● ${count} of ${v.routes.length} active` : "No connections"}</small>
                    <div>{v.routes.slice(0, 3).map(([id, label]) =>
                      <small key={id} className={active.includes(id) ? "online" : ""}>{active.includes(id) ? "● " : "+ "}{label}</small>)}
                      {v.routes.length > 3 && "+" + (v.routes.length - 3)}</div>
                  </button>;
                })}
              </div>
              {!results.length && <div className="row">No matching providers<button onClick={() => { setFilter("All"); setOnly(false); setQuery(""); }}>Clear filters</button></div>}
            </>}
            {detail && <button onClick={() => setDetail("")}>← Providers</button>}
            {selected && <>
              <h3>{selected.name}</h3>
              {selected.routes.map(([id, label]) => <div className="row" key={id}>
                {label}<button aria-pressed={active.includes(id)} onClick={() => toggle(id)}>{active.includes(id) ? "Disconnect" : "Connect"}</button>
              </div>)}
            </>}
            {detail === "add" && <form onSubmit={e => {
              e.preventDefault();
              const name = String(new FormData(e.currentTarget).get("name")).trim();
              if (!name) return;
              const id = "demo-" + custom.length;
              setCustom([...custom, name]);
              setActive([...active, id]);
              setQuery(""); setFilter("Custom"); setDetail("");
            }}>
              <h3>Add endpoint</h3>
              <label>Endpoint name <input name="name" required pattern=".*\S.*" maxLength={32} placeholder="My local gateway" /></label>
              <button className="primary">Add demo endpoint</button>
            </form>}
            {page === 0 && <>
              <h3>OpenAI-compatible endpoint</h3>
              <div className="row"><code>http://localhost:20128/v1</code></div>
              <h3>API keys</h3><div className="row">Demo client <code>sk-demo-••••</code></div>
            </>}
            {page === 2 && <>
              <h3>Model fallback</h3>
              <div className="row">{chain.join(" → ")}<button onClick={() => setReverse(!reverse)}>Reverse order</button></div>
              <button onClick={() => setFailed(!failed)}>{failed ? "Restore quota" : "Simulate quota limit"}</button>
              <div className="row" role="status">{failed ? chain[0] + " hit its limit. " : ""}Routing to {chain[Number(failed)]}</div>
            </>}
            {page >= 3 && <>
              <h3>{page === 3 ? "Requests today" : "Remaining quota"}</h3>
              {all.filter(v => v.routes.some(([id]) => active.includes(id))).map(v => {
                const value = 15 + v.name.charCodeAt(0) * v.name.length % 83;
                return <div className="row" key={v.id}>{v.name}<meter max="100" value={value} />{page === 3 ? value * 12 : value + "%"}</div>;
              })}
              {!active.length && "Connect a provider to see data."}
            </>}
          </div>
        </div>
      </div>
      <figcaption>Interactive demo · v{version} · Sample data
        <button onClick={() => {
          navigate(1); setLight(false); setActive(sample); setQuery(""); setFilter("All");
          setOnly(false); setCustom([]); setFailed(false); setReverse(false);
        }}>Reset demo</button>
      </figcaption>
    </figure>
  );
}
