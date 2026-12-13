import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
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
await build({
  entryPoints: ["scripts/dashboard-demo/app.jsx"],
  outfile: dest + "/app.js",
  loader: { ".js": "jsx" },
  jsx: "automatic",
  bundle: true,
  minify: true,
  plugins: [{
    name: "demo-catalog",
    setup(builder) {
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
await writeFile(dest + "/dashboard.css", css + `
@font-face{font-family:"Material Symbols Outlined";src:url(data:font/woff2;base64,${font})}
:root{--font-inter:Arial,sans-serif}
`);
await writeFile(dest + "/index.html", `<!doctype html>
<html lang="en" class="dark fonts-loaded">
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src data:; img-src 'self' data: blob:; form-action 'none'; base-uri 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>10router demo</title>
<link rel="stylesheet" href="./dashboard.css">
<link rel="stylesheet" href="./app.css">
<body class="font-sans antialiased"><div id="root"></div><script src="./app.js"></script></body></html>`);
