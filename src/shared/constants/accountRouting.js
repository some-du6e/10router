export const ACCOUNT_ROUTING_OPTIONS = [
  { value: "fill-first", label: "Fill first" },
  { value: "round-robin", label: "Round robin" },
  { value: "soonest-reset", label: "Soonest reset" },
];

export const SOONEST_RESET_PROVIDER_IDS = ["claude", "codex", "antigravity", "grok-cli"];

export const SOONEST_RESET_HINT = "Use Claude, Codex, Antigravity and Grok CLI accounts whose weekly quota resets soonest, then their session reset. Keeps existing session affinity. Uses account priority while quota data is unavailable.";

export function providerRoutingOptions(provider) {
  return [
    { value: "inherit", label: "Use global setting" },
    ...ACCOUNT_ROUTING_OPTIONS.filter(option => option.value !== "soonest-reset" || SOONEST_RESET_PROVIDER_IDS.includes(provider)),
  ];
}
