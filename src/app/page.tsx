import DashboardDemo from "./DashboardDemo.js";
import LogoMark from "../shared/components/LogoMark.js";
import "./landing.css";

const repo = "https://github.com/some-du6e/10router";
const providers = [
  ["openai", "OpenAI"], ["claude", "Claude"], ["gemini", "Gemini"],
  ["deepseek", "DeepSeek"], ["mistral", "Mistral"], ["github", "Copilot"],
];

export const metadata = { title: "10router | Local AI gateway" };

export default function Landing() {
  return (
    <main className="lander">
      <header>
        <strong><LogoMark className="brand" />10router</strong>
        <nav>
          <a href={repo + "#readme"}>Docs</a>
          <a href={repo}>GitHub ↗</a>
          <a className="dashboard" href={(process.env.NEXT_PUBLIC_DEMO_BASE || "") + "/dashboard"}>Dashboard →</a>
        </nav>
      </header>
      <section>
        <h1>One endpoint. <em>40+ providers.</em></h1>
        <p>Connect your AI accounts to one local, OpenAI-compatible API. Switch models and fall back automatically when you hit a limit.</p>
        <div className="actions">
          <a href="#install">Get started ↓</a>
          <code>npm install -g 10router</code>
        </div>
        <ul className="provider-logos" aria-label="Supported providers">
          {providers.map(([icon, name]) => (
            <li key={icon}>
              <img src={`/providers/${icon}.png`} width="28" height="28" alt="" />
              {name}
            </li>
          ))}
        </ul>
      </section>
      <DashboardDemo />
      <article id="install">
        <h2>Run it locally.</h2>
        <ol>
          <li>Install the CLI with <code>npm install -g 10router</code>.</li>
          <li>Run <code>10router</code> and follow the setup prompts in your browser.</li>
          <li>Connect a provider in the <a href={(process.env.NEXT_PUBLIC_DEMO_BASE || "") + "/dashboard/providers"}>dashboard</a>, then point your client at <code>http://localhost:20128/v1</code>.</li>
        </ol>
      </article>
    </main>
  );
}
