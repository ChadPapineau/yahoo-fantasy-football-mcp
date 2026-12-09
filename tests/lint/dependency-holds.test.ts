// dependency-holds.test.ts — a deferred dependency update must not be forgotten (docs/plan/04 §1,
// §2; the dependency review of 2026-12-09, docs/qa/2026-12-09-dependency-review.md). Every HOLD
// ignore rule in .github/dependabot.yml is listed below with its re-check date; from that date (UTC)
// this file fails and names the rule to revisit. Until then it checks the hold is real: the date is
// a real YYYY-MM-DD day (a mistyped one fails at once instead of never expiring), the rule is in
// dependabot.yml, its comment carries the same date and says what an update-types rule does not
// stop, and the lockfile keeps the held version. Reads the files; changes nothing.
import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { ROOT } from "./helpers.js";

interface IgnoreRule {
  "dependency-name": string;
  "update-types"?: string[];
  versions?: string[];
}
interface Dependabot {
  updates: { "package-ecosystem": string; ignore?: IgnoreRule[] }[];
}
interface Lock {
  packages: Record<string, { version?: string }>;
}

interface Hold {
  /** The ignore rule exactly as .github/dependabot.yml writes it. */
  rule: IgnoreRule;
  /** The day (YYYY-MM-DD, UTC) the hold must be revisited. */
  recheck: string;
  /** Every locked copy of the package is this version (`exact`) or older than it (`below`). */
  lock: { exact: string } | { below: string };
  /** Why it is held, for the failure message. */
  why: string;
}

const HOLDS: readonly Hold[] = [
  {
    rule: {
      "dependency-name": "hyparquet",
      "update-types": ["version-update:semver-minor", "version-update:semver-patch"],
    },
    recheck: "2027-01-11",
    lock: { exact: "1.32.0" },
    why: "the runtime parquet reader stays at 1.32.0 through the fantasy playoffs (the owner, 2026-12-09)",
  },
  {
    rule: { "dependency-name": "eslint-plugin-import-x", versions: [">=4.19.0"] },
    recheck: "2027-01-11",
    lock: { below: "4.19.0" },
    why: "4.19.0 requires unrs-resolver ^1.13.0, which can download and load a native binding at lint time",
  },
  {
    rule: { "dependency-name": "unrs-resolver", versions: [">=1.13.0"] },
    recheck: "2027-01-11",
    lock: { below: "1.13.0" },
    why: "1.13.0 downloads and loads a native binding from outside the lockfile when the locked one does not load",
  },
];

/**
 * True from the first instant (UTC) of the hold's re-check day. Throws unless the date is a real
 * YYYY-MM-DD day: the parse must succeed and print back as the same day.
 */
function expired(hold: Pick<Hold, "recheck">, nowMs: number): boolean {
  const day = Date.parse(`${hold.recheck}T00:00:00.000Z`);
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== hold.recheck) {
    throw new Error(`re-check date ${JSON.stringify(hold.recheck)} is not a real YYYY-MM-DD day`);
  }
  return nowMs >= day;
}

/** -1, 0 or 1 as `a` is older than, equal to or newer than `b` (plain x.y.z versions). */
function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");
const configText = read(".github/dependabot.yml");
const config = parse(configText) as Dependabot;
const lock = JSON.parse(read("package-lock.json")) as Lock;
const npmIgnores = config.updates.find((u) => u["package-ecosystem"] === "npm")?.ignore ?? [];

/** The comment lines directly above `- dependency-name: "<name>"` in dependabot.yml. */
function commentAbove(name: string): string {
  const lines = configText.split("\n");
  const at = lines.findIndex((l) => l.trim() === `- dependency-name: "${name}"`);
  const out: string[] = [];
  for (let i = at - 1; i >= 0 && lines[i]?.trim().startsWith("#"); i--) out.unshift(lines[i] ?? "");
  return out.join("\n");
}

const describeRule = (h: Hold) =>
  `${h.rule["dependency-name"]} ${JSON.stringify(h.rule.versions ?? h.rule["update-types"])}`;

describe.each(HOLDS.map((h) => [h.rule["dependency-name"], h] as const))("hold: %s", (_, hold) => {
  it("has not reached its re-check date", () => {
    expect(
      expired(hold, Date.now()),
      `The Dependabot hold on ${describeRule(hold)} reached its re-check date ${hold.recheck}: ` +
        `revisit it in .github/dependabot.yml (${hold.why}), review the newest release, then lift ` +
        `the rule or give it a new date here and in its comment.`,
    ).toBe(false);
  });

  it("is an ignore rule of the npm updates", () => {
    expect(npmIgnores).toContainEqual(hold.rule);
  });

  it("is dated with a real calendar day, YYYY-MM-DD", () => {
    expect(() => expired(hold, 0)).not.toThrow();
  });

  it("is dated in the comment above its rule", () => {
    const comment = commentAbove(hold.rule["dependency-name"]);
    expect(comment).toContain("HOLD");
    expect(comment).toContain(`re-check ${hold.recheck}`);
  });

  // Dependabot applies only `versions` to a security update (dependabot-core,
  // IgnoreCondition#ignored_versions), so a hold written with `update-types` still lets a security
  // update through, and one without semver-major lets a major through. Its comment says so.
  it("says in its comment what an update-types rule does not stop", () => {
    const types = hold.rule["update-types"];
    if (!types) return;
    const prose = commentAbove(hold.rule["dependency-name"])
      .split("\n")
      .map((l) => l.replace(/^\s*#\s*/, ""))
      .join(" ");
    expect(prose).toContain("a Dependabot security update");
    if (!types.includes("version-update:semver-major")) expect(prose).toContain("a major release");
  });

  it("keeps the held version in the lockfile", () => {
    const name = hold.rule["dependency-name"];
    const copies = Object.entries(lock.packages).filter(([k]) =>
      k.endsWith(`node_modules/${name}`),
    );
    expect(copies.length, name).toBeGreaterThan(0);
    for (const [k, v] of copies) {
      const version = v.version ?? "";
      if ("exact" in hold.lock) expect(version, k).toBe(hold.lock.exact);
      else expect(compareVersions(version, hold.lock.below), `${k}@${version}`).toBe(-1);
    }
  });
});

describe("dependency holds", () => {
  it("every HOLD comment in dependabot.yml has an entry here", () => {
    const held = npmIgnores
      .map((r) => r["dependency-name"])
      .filter((name) => commentAbove(name).includes("HOLD"));
    expect(held.sort()).toEqual(HOLDS.map((h) => h.rule["dependency-name"]).sort());
  });

  it("a hold expires at the first instant (UTC) of its re-check day, not before", () => {
    const day = Date.parse("2027-01-11T00:00:00.000Z");
    expect(expired({ recheck: "2027-01-11" }, day - 1)).toBe(false);
    expect(expired({ recheck: "2027-01-11" }, day)).toBe(true);
    expect(expired({ recheck: "2027-01-11" }, day + 86_400_000)).toBe(true);
  });

  // Date.parse gives NaN for a malformed day and `now >= NaN` is false forever, so a typo made when
  // a hold is extended would keep it from ever expiring; 2027-02-30 would expire on 2 March.
  it("refuses a re-check date that is not a real YYYY-MM-DD day", () => {
    const later = Date.parse("2100-01-01T00:00:00.000Z");
    for (const bad of [
      "2027-1-11",
      "2027-13-01",
      "2027/01/11",
      "2027-02-30",
      "2027-02-29",
      "2027-01-11T00:00Z",
      " 2027-01-11",
      "",
    ]) {
      expect(() => expired({ recheck: bad }, later), JSON.stringify(bad)).toThrow(
        /not a real YYYY-MM-DD day/,
      );
    }
    expect(expired({ recheck: "2028-02-29" }, later)).toBe(true); // a leap day is a real day
  });

  it("compares plain versions numerically", () => {
    expect(compareVersions("4.18.1", "4.19.0")).toBe(-1);
    expect(compareVersions("4.19.0", "4.19.0")).toBe(0);
    expect(compareVersions("4.100.0", "4.19.0")).toBe(1);
    expect(compareVersions("1.12.2", "1.13.0")).toBe(-1);
    expect(compareVersions("2.0.0", "1.13.0")).toBe(1);
  });
});
