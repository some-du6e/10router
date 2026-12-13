import LogoMark from "../shared/components/LogoMark.js";
import "./landing.css";

const repo = "https://github.com/some-du6e/10router";

export const metadata = { title: "10router | Local AI gateway" };

function Router() {
  return (
    <svg className="machine" viewBox="0 0 600 500" aria-hidden="true">
      <defs>
        <pattern id="vents" width="6" height="6" patternUnits="userSpaceOnUse">
          <circle cx="3" cy="3" r="1.4" />
        </pattern>
        <filter id="shadow" x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="12" />
        </filter>
      </defs>
      <path d="M100 330 310 220 520 330 310 455Z" opacity=".22" filter="url(#shadow)" />
      <g stroke="currentColor" fill="none" strokeWidth="2">
        {Array.from({ length: 5 }, (_, i) => (
          <g key={i} transform={`translate(${i*22} ${i*12})`}>
            <path d="M173 188 70 132 Q52 121 70 110 L175 51" transform={`translate(0 ${-i*20})`} />
            <path d="M385 293 453 332 Q471 342 453 352 L339 418" />
          </g>
        ))}
        {[0, 1, 2].map(i => (
          <g key={i} transform={`translate(300 ${310-i*66})`} strokeLinejoin="round">
            <path fill="#282925" d="M-177 0v42L0 142l177-100V0Z" />
            <path fill={i === 1 ? "#fc5924" : "#deded5"} d="M-185 0v38q0 7 8 12L-9 145q9 5 18 0l168-95q8-5 8-12V0Z" />
            <path fill="#191b18" opacity=".17" stroke="none" d="M0 147V90L184 0v39q0 6-7 10L9 144Z" />
            <rect transform="matrix(1 .565 -1 .565 0 -108)" width="191" height="191" rx="10" fill={i === 1 ? "#ff793c" : "#fffef6"} />
            <g transform="matrix(1 .565 0 1 -165 27)">
              <rect width="78" height="20" rx="3" fill="#242520" />
              {[10,24,38,52,66].map(x => <circle key={x} cx={x} cy="10" r="3" stroke="none" fill={x === 52 ? "#777" : "#ff743a"} />)}
              <rect x="100" width="46" height="22" fill="url(#vents)" stroke="none" />
            </g>
            <g transform="matrix(1 -.565 0 1 22 121)">
              {Array.from({length: 16}, (_, n) => <path key={n} d={`M${n*6} 0v-18`} strokeWidth="3" strokeLinecap="round" />)}
              <text x="115" y="-3" stroke="none" fill="currentColor" fontFamily="monospace" fontSize="14">0{3-i}</text>
            </g>
          </g>
        ))}
      </g>
      <g transform="matrix(1 .565 -1 .565 300 124)" fontSize="108">
        <LogoMark className="stamp" />
      </g>
    </svg>
  );
}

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
        <div>
          <h1>One endpoint.<br /><em>40+ providers.</em></h1>
          <p>Run your own AI gateway. Route requests across models and accounts with automatic fallback, all through one OpenAI-compatible API.</p>
          <div className="actions">
            <a href="#install">Get started <span>↓</span></a>
            <code>npm install -g 10router</code>
          </div>
        </div>
        <Router />
      </section>
      <aside aria-label="Supported providers">
        {["OpenAI", "Claude", "Gemini", "DeepSeek", "Mistral"].map(name => (
          <strong key={name}><i style={{backgroundImage: `url(/providers/${name.toLowerCase()}.png)`}} />{name}</strong>
        ))}
        <a href={repo + "#providers"}>All providers ↗</a>
      </aside>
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
