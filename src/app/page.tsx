import LogoMark from "../shared/components/LogoMark.js";
import "./landing.css";

const repo = "https://github.com/some-du6e/10router";

export const metadata = { title: "10router | Local AI gateway" };

export default function Landing() {
  return (
    <main className="lander">
      <header>
        <strong><LogoMark className="brand" />10router</strong>
        <nav>
          <a href={repo + "#readme"}>Docs</a>
          <a href={repo}>GitHub ↗</a>
          <a className="dashboard" href="/dashboard">Dashboard →</a>
        </nav>
      </header>
      <section>
        <h1>One endpoint. <em>40+ providers.</em></h1>
        <p>Connect your AI accounts to one local, OpenAI-compatible API. Switch models and fall back automatically when you hit a limit.</p>
        <div className="actions">
          <a href="#install">Get started ↓</a>
          <code>npm install -g 10router</code>
        </div>
      </section>
      <figure>
        <a href="/providers-dashboard.webp" aria-label="View the Providers dashboard screenshot at full size">
          <picture>
            <img src="/providers-dashboard.webp" width="1440" height="1050" alt="10router Providers dashboard showing connected accounts by vendor" />
          </picture>
        </a>
      </figure>
      <article id="install">
        <h2>Run it locally.</h2>
        <ol>
          <li>Install the CLI with <code>npm install -g 10router</code>.</li>
          <li>Run <code>10router</code> and follow the setup prompts in your browser.</li>
          <li>Connect a provider in the <a href="/dashboard/providers">dashboard</a>, then point your client at <code>http://localhost:20128/v1</code>.</li>
        </ol>
      </article>
    </main>
  );
}
