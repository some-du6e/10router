"use client";

import { useEffect, useRef, useState } from "react";
import { version } from "../../package.json";

const demoUrl = process.env.NEXT_PUBLIC_DEMO_BASE ? "/interactive-demo/" : "/interactive-demo/index.html";

function DemoFrame() {
  const frame = useRef<HTMLIFrameElement>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (!attempt) setAttempt(1);
      else setStatus("failed");
    }, 8000);
    function receive(event: MessageEvent) {
      if (event.source !== frame.current?.contentWindow || event.data !== "10router:ready") return;
      window.clearTimeout(timer);
      setStatus("ready");
    }
    window.addEventListener("message", receive);
    // The frame may have rendered before hydration installed the listener.
    frame.current?.contentWindow?.postMessage("10router:ping", "*");
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("message", receive);
    };
  }, [attempt]);

  return (
    <div className="demo-frame">
      <iframe key={attempt} ref={frame} title="Interactive 10router dashboard" sandbox="allow-scripts"
        src={attempt ? demoUrl + "?retry=1" : demoUrl} />
      {status !== "ready" && (
        <div role="status" className="demo-start">
          {status === "failed" ? <>
            The embedded dashboard didn’t start.
            <a href={demoUrl} target="_blank" rel="noopener noreferrer">Open demo in a new tab ↗</a>
          </> : attempt ? "Retrying dashboard…" : "Loading dashboard…"}
        </div>
      )}
    </div>
  );
}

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
      <DemoFrame key={session} />
    </figure>
  );
}
