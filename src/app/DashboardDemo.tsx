"use client";

import { useState } from "react";
import { version } from "../../package.json";

export default function DashboardDemo() {
  const [session, setSession] = useState(0);
  const [expanded, setExpanded] = useState(false);
  return (
    <figure id="demo" className={expanded ? "expanded" : ""}>
      <figcaption>
        <span>Dashboard demo · v{version} · Use sample credentials only</span>
        <button onClick={() => setSession(value => value + 1)}>Reset</button>
        <button onClick={() => setExpanded(!expanded)}>{expanded ? "Exit demo" : "Expand ↗"}</button>
      </figcaption>
      <iframe key={session} title="Interactive 10router dashboard" sandbox="allow-scripts" src="/interactive-demo/index.html" />
    </figure>
  );
}
