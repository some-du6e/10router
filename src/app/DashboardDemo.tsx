"use client";

import { useEffect, useRef, useState } from "react";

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
  const [minimized, setMinimized] = useState(false);

  function expand() {
    setMinimized(false);
    setExpanded(!expanded);
  }

  return (
    <figure id="demo" className={expanded ? "expanded" : minimized ? "minimized" : ""}>
      <figcaption>
        <div className="traffic">
          <button title="Reset demo" aria-label="Reset demo" onClick={() => {
            setSession(value => value + 1);
            setMinimized(false);
          }}>×</button>
          <button title={minimized ? "Restore" : "Minimize"} aria-label={minimized ? "Restore" : "Minimize"}
            onClick={() => { setExpanded(false); setMinimized(!minimized); }}>−</button>
          <button title={expanded ? "Exit full screen" : "Expand"} aria-label={expanded ? "Exit full screen" : "Expand"}
            onClick={expand}>↗</button>
        </div>
        <span onDoubleClick={expand} title="Use sample credentials only">10router Demo</span>
        <button className="resize" aria-label={expanded ? "Restore window" : "Expand window"} onClick={expand}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d={expanded ? "M1 5h4V1m6 0v4h4M1 11h4v4m6 0v-4h4" : "M2 6V2h4m4 0h4v4M2 10v4h4m4 0h4v-4"} />
          </svg>
        </button>
      </figcaption>
      <DemoFrame key={session} />
    </figure>
  );
}
