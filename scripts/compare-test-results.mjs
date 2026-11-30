import { readFileSync } from "node:fs";

function load(file) {
  const report = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(report.testResults) || !report.testResults.length || !report.numTotalTests) {
    throw new Error(`Empty or invalid Vitest report: ${file}`);
  }
  const statuses = new Map();
  const occurrences = new Map();
  for (const suite of report.testResults) {
    const name = suite.name.replaceAll("\\", "/");
    const index = name.lastIndexOf("/tests/");
    if (index < 0) throw new Error(`Test path is outside tests/: ${name}`);
    const path = name.slice(index + 1);
    for (const test of suite.assertionResults) {
      // Retries repeat a test name, so count occurrences instead of overwriting them.
      const name = `${path} :: ${test.fullName}`;
      const seen = (occurrences.get(name) || 0) + 1;
      occurrences.set(name, seen);
      statuses.set(seen === 1 ? name : `${name} [${seen}]`, test.status);
    }
    if (!suite.assertionResults.length && suite.status === "failed") {
      statuses.set(`${path} :: (file failed to load)`, "failed");
    }
  }
  return { statuses, failed: report.numFailedTests, total: report.numTotalTests };
}

const base = load(process.argv[2]);
const head = load(process.argv[3]);
console.log(`base: ${base.failed}/${base.total} failed; head: ${head.failed}/${head.total} failed`);
const regressions = [...head.statuses].filter(([name, status]) =>
  status === "failed" && base.statuses.get(name) !== "failed");
const missing = [...base.statuses].filter(([name, status]) =>
  status === "passed" && !head.statuses.has(name));
for (const [name] of regressions) console.error(`New failure: ${name}`);
for (const [name] of missing) console.error(`Previously passing test disappeared: ${name}`);
if (regressions.length || missing.length) process.exitCode = 1;
