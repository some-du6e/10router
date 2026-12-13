import { useSyncExternalStore, useMemo } from "react";

const listeners = new Set();
const subscribe = fn => { listeners.add(fn); return () => listeners.delete(fn); };
const history = ["/dashboard/providers"];
const notify = () => listeners.forEach(fn => fn());
const router = {
  push(url) { history.push(url); notify(); },
  replace(url) { history[history.length - 1] = url; notify(); },
  back() { if (history.length > 1) history.pop(); notify(); },
  refresh: notify,
  prefetch() {},
};
export const useRouter = () => router;
function useUrl() {
  const path = useSyncExternalStore(subscribe, () => history.at(-1));
  return useMemo(() => new URL(path, location.href), [path]);
}
export const usePathname = () => useUrl().pathname;
export const useSearchParams = () => useUrl().searchParams;
export function useParams() {
  const [, , , kind, id] = usePathname().split("/");
  return { kind, id: id || kind };
}
export function notFound() { throw new Error("Page unavailable in demo"); }

export default function Link({ href, onClick, prefetch, replace, scroll, ...props }) {
  return <a {...props} href={href} onClick={event => {
    onClick?.(event);
    if (event.defaultPrevented) return;
    event.preventDefault();
    if (href.startsWith("/dashboard")) router[replace ? "replace" : "push"](href);
  }} />;
}
