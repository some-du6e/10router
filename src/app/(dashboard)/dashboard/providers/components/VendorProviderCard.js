"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Card, Badge } from "@/shared/components";
import ProviderIcon from "@/shared/components/ProviderIcon";
import { getProviderIconSrc } from "@/shared/utils/providerIcon";
import { pillsThatFit } from "../pillFit";

// Connected endpoints first, then the rest in the vendor's own order.
const pillOrder = (routes) => [
  ...routes.filter((r) => r.connected > 0 || r.isReady),
  ...routes.filter((r) => !(r.connected > 0 || r.isReady)),
];

function EndpointPill({ route }) {
  const { label, href, connected, error, errorCode, allDisabled, isReady } = route;

  let tone = "border-border border-dashed text-text-subtle group-hover/card:text-text-muted";
  let lead = <span className="material-symbols-outlined text-[12px]">add</span>;
  let title = `${label} — not connected`;

  if (allDisabled) {
    tone = "bg-surface-2 text-text-muted border-transparent";
    lead = <span className="material-symbols-outlined text-[12px]">pause_circle</span>;
    title = `${label} — disabled`;
  } else if (error > 0 && connected === 0) {
    tone = "bg-red-500/10 text-red-600 dark:text-red-400 border-red-500/20";
    lead = <span className="size-[5px] shrink-0 rounded-full bg-current" />;
    title = `${label} — ${error} error${errorCode ? ` (${errorCode})` : ""}`;
  } else if (connected > 0 || isReady) {
    tone = "bg-green-500/10 text-green-600 dark:text-green-400 border-green-500/20";
    lead = <span className="size-[5px] shrink-0 rounded-full bg-current" />;
    title = connected > 0 ? `${label} — ${connected} connected` : `${label} — ready`;
  }

  return (
    <Link
      href={href}
      title={title}
      onClick={(e) => e.stopPropagation()}
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-[3px] text-[11px] font-medium leading-[1.45] transition-colors ${tone}`}
    >
      {lead}
      {label}
      {connected > 1 && (
        <span className="font-bold tabular-nums opacity-70">{connected}</span>
      )}
      {connected > 0 && error > 0 && (
        <span
          className="size-[5px] shrink-0 rounded-full bg-red-500"
          title={`${error} error${errorCode ? ` (${errorCode})` : ""}`}
        />
      )}
    </Link>
  );
}

EndpointPill.propTypes = {
  route: PropTypes.shape({
    label: PropTypes.string.isRequired,
    href: PropTypes.string.isRequired,
    connected: PropTypes.number,
    error: PropTypes.number,
    errorCode: PropTypes.string,
    allDisabled: PropTypes.bool,
    isReady: PropTypes.bool,
  }).isRequired,
};

/**
 * One card for a vendor with several registry endpoints (OpenAI = Codex + API +
 * Azure). Every endpoint is shown at once as its own pill carrying its own
 * connection state — there is nothing to switch between, and each pill links
 * straight to that endpoint's detail page.
 */
export default function VendorProviderCard({ vendor, routes }) {
  const router = useRouter();
  const [expanded, setExpanded] = useState(false);
  const pillStripRef = useRef(null);

  const activeCount = routes.filter((r) => r.connected > 0 || r.isReady).length;
  const ordered = pillOrder(routes);
  // Pills that fit whole on one line; the rest go behind "+N" instead of being
  // clipped at the card edge. Measured from a hidden copy of every pill.
  const measureRef = useRef(null);
  const [fitCount, setFitCount] = useState(ordered.length);
  const routeKey = ordered.map((r) => `${r.id}:${r.connected}:${r.label}`).join("|");
  useLayoutEffect(() => {
    const strip = pillStripRef.current;
    const measure = measureRef.current;
    if (!strip || !measure) return;
    const update = () => {
      const widths = [...measure.children].map((el) => el.getBoundingClientRect().width);
      setFitCount(pillsThatFit(widths, strip.clientWidth));
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [routeKey]);
  const visible = expanded ? ordered : ordered.slice(0, fitCount);
  const hiddenCount = ordered.length - visible.length;

  // Let vertical mouse-wheel scrolling pan an expanded pill strip horizontally
  // while it still has horizontal room, without hijacking normal page scroll
  // on collapsed cards or past the ends of the strip.
  useEffect(() => {
    const el = pillStripRef.current;
    if (!expanded || !el) return;
    const onWheel = (event) => {
      if (event.ctrlKey) return;
      if (el.scrollWidth <= el.clientWidth) return;
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      const lineHeight = 16;
      const deltaPx =
        event.deltaMode === 1
          ? event.deltaY * lineHeight
          : event.deltaMode === 2
            ? event.deltaY * el.clientWidth
            : event.deltaY;
      const maxScroll = el.scrollWidth - el.clientWidth;
      const canScrollRight = deltaPx > 0 && el.scrollLeft < maxScroll - 1;
      const canScrollLeft = deltaPx < 0 && el.scrollLeft > 1;
      if (!canScrollRight && !canScrollLeft) return;
      event.preventDefault();
      el.scrollLeft += deltaPx;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [expanded]);

  // The card navigates on click, but is not itself a <Link>: it contains the
  // endpoint pills (links) and the +N button, and nesting interactive elements
  // inside an anchor is invalid HTML. The vendor name below is the real link,
  // so keyboard and screen-reader users still get a proper target.
  const goToVendor = (e) => {
    // Let a pill or the +N button handle its own click.
    if (e.target.closest("a, button")) return;
    router.push(routes[0].href);
  };

  return (
    <div className="group/card min-w-0">
      <Card
        padding="xs"
        onClick={goToVendor}
        className="relative flex h-full min-h-[104px] min-w-0 flex-col justify-center overflow-hidden transition-colors hover:bg-black/[0.01] dark:hover:bg-white/[0.01] cursor-pointer"
      >
        <div className="flex min-w-0 items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <div
              className="size-8 shrink-0 rounded-lg flex items-center justify-center"
              style={{
                backgroundColor: vendor.color
                  ? vendor.color.length > 7
                    ? vendor.color
                    : `${vendor.color}15`
                  : undefined,
              }}
            >
              <ProviderIcon
                src={getProviderIconSrc(vendor.icon)}
                alt={vendor.name}
                size={30}
                className="object-contain rounded-lg max-w-[30px] max-h-[30px]"
                fallbackText={vendor.name.slice(0, 2).toUpperCase()}
                fallbackColor={vendor.color}
              />
            </div>
            <div className="min-w-0">
              <h3 className="flex min-w-0 items-center gap-1.5 font-semibold">
                <Link href={routes[0].href} className="truncate hover:underline">
                  {vendor.name}
                </Link>
              </h3>
              <div className="flex min-w-0 items-center gap-1.5 text-xs">
                {activeCount > 0 ? (
                  <Badge variant="success" size="sm" dot>
                    {routes.length === 1 ? "Active" : `${activeCount} of ${routes.length} active`}
                  </Badge>
                ) : (
                  <span className="text-text-muted">
                    {routes.length === 1 ? "Not connected" : `${routes.length} endpoints`}
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>
        <div
          ref={pillStripRef}
          onClick={(e) => e.stopPropagation()}
          className="mt-3 -mb-1 flex min-w-0 flex-nowrap items-center gap-1.5 overflow-x-auto overflow-y-hidden pb-1"
        >
          {visible.map((route) => (
            <EndpointPill key={route.id} route={route} />
          ))}
          {hiddenCount > 0 && (
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setExpanded(true);
              }}
              title={`Show ${hiddenCount} more endpoint${hiddenCount > 1 ? "s" : ""}`}
              className="inline-flex shrink-0 items-center rounded-full bg-surface-2 px-2.5 py-[3px] text-[11px] font-semibold leading-[1.45] text-text-muted transition-colors hover:bg-surface-3 hover:text-text-main"
            >
              +{hiddenCount}
            </button>
          )}
        </div>
        {/* Zero-size, so it adds no scroll width: every pill at its natural width. */}
        <div aria-hidden="true" className="pointer-events-none invisible absolute h-0 w-0 overflow-hidden">
          <div ref={measureRef} className="flex w-max gap-1.5">
            {ordered.map((route) => (
              <EndpointPill key={route.id} route={route} />
            ))}
          </div>
        </div>
      </Card>
    </div>
  );
}

VendorProviderCard.propTypes = {
  vendor: PropTypes.shape({
    id: PropTypes.string.isRequired,
    name: PropTypes.string.isRequired,
    icon: PropTypes.string.isRequired,
    color: PropTypes.string,
  }).isRequired,
  routes: PropTypes.arrayOf(PropTypes.object).isRequired,
};
