import { build } from "esbuild";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import registry from "../../open-sse/providers/registry/index.js";

// Only the public catalog belongs in a static demo. Leave OAuth and executor
// configuration out of the browser bundle entirely.
const fields = new Set([
  "id", "alias", "uiAlias", "category", "display", "features", "priority",
  "hidden", "hasFree", "thinkingConfig", "regions", "defaultRegion", "noAuth",
  "hasProviderSpecificData", "passthroughModels", "hasOAuth", "authModes",
  "authHint", "serviceKinds", "hiddenKinds", "mediaPriority", "models",
]);
const catalog = registry.map(entry => Object.fromEntries(
  Object.entries(entry).filter(([key]) => fields.has(key))
));

const dest = "public/interactive-demo";
await mkdir(dest, { recursive: true });
const { outputFiles } = await build({
  write: false,
  entryPoints: ["scripts/dashboard-demo/app.jsx"],
  outfile: dest + "/app.js",
  loader: { ".js": "jsx" },
  jsx: "automatic",
  bundle: true,
  minify: true,
  plugins: [{
    name: "demo-catalog",
    setup(builder) {
      builder.onResolve({ filter: /^@\/shared\/utils\/providerIcon(\.js)?$/ }, () => ({
        path: "icons", namespace: "demo",
      }));
      builder.onLoad({ filter: /^icons$/, namespace: "demo" }, async () => {
        const files = (await readdir("public/providers")).filter(file => file.endsWith(".png"));
        const icons = await Promise.all(files.map(async file => [
          file.slice(0, -4), "data:image/png;base64," + await readFile("public/providers/" + file, "base64"),
        ]));
        return {
          resolveDir: process.cwd(),
          contents: `
            import { resolveProviderIconId } from "./src/shared/utils/providerIcon.js";
            export { resolveProviderIconId, markProviderIconMissing } from "./src/shared/utils/providerIcon.js";
            const icons = ${JSON.stringify(Object.fromEntries(icons))};
            export function getProviderIconSrc(provider) {
              const id = resolveProviderIconId(provider);
              return Object.hasOwn(icons, id) ? icons[id] : null;
            }`,
        };
      });
      builder.onLoad({ filter: /providers\/registry\/index\.js$/ }, () => ({
        contents: JSON.stringify(catalog), loader: "json",
      }));
    },
  }],
  define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
  alias: {
    os: "./scripts/dashboard-demo/os.js",
    "next/link": "./scripts/dashboard-demo/router.jsx",
    "next/navigation": "./scripts/dashboard-demo/router.jsx",
    "next/dynamic": "./scripts/dashboard-demo/dynamic.jsx",
    "next/image": "./scripts/dashboard-demo/image.jsx",
  },
});
const from = "src/app/globals.css";
const { css } = await postcss([tailwind()]).process(await readFile(from, "utf8"), { from });
const font = await readFile("src/app/fonts/material-symbols-outlined.woff2", "base64");
// The sandbox has an opaque origin. Embed boot assets so same-origin resource
// policies cannot block them, and authorize only this exact script.
const script = outputFiles.find(file => file.path.endsWith("app.js")).text.replace(/\r\n?/g, "\n");
const styles = outputFiles.filter(file => file.path.endsWith(".css")).map(file => file.text).join("\n");
const hash = createHash("sha256").update(script).digest("base64");
if (/<\/script/i.test(script) || /<\/style/i.test(css + styles)) throw new Error("Unsafe inline demo asset");
await writeFile(dest + "/index.html", `<!doctype html>
<html lang="en" class="dark fonts-loaded">
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; font-src data:; img-src 'self' data: blob:; form-action 'none'; base-uri 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>10router demo</title>
<link rel="icon" href="/favicon.svg">
<style>${css}
@font-face{font-family:"Material Symbols Outlined";src:url(data:font/woff2;base64,${font})}
${styles}</style>
<body class="font-sans antialiased"><div id="root"></div><script>${script}</script></body></html>`);
