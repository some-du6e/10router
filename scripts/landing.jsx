import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import Landing from "../src/app/page.tsx";

const root = createRoot(document.getElementById("app"));
flushSync(() => root.render(<Landing />));
if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
