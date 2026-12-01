import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const vendorCardPath = join(
  here,
  "../../src/app/(dashboard)/dashboard/providers/components/VendorProviderCard.js",
);
const customCardPath = join(
  here,
  "../../src/app/(dashboard)/dashboard/providers/components/CustomEndpointCard.tsx",
);

describe("Provider card pill strip horizontal scroll", () => {
  it("keeps VendorProviderCard pill strip horizontally scrollable instead of clipping", () => {
    const source = readFileSync(vendorCardPath, "utf8");
    expect(source).toContain("overflow-x-auto");
    expect(source).not.toMatch(/flex-nowrap[^\n"]*overflow-hidden/);
  });

  it("keeps CustomEndpointCard pill strip horizontally scrollable instead of clipping", () => {
    const source = readFileSync(customCardPath, "utf8");
    expect(source).toContain("overflow-x-auto");
    expect(source).not.toMatch(/flex-nowrap[^\n"]*overflow-hidden/);
  });
});
