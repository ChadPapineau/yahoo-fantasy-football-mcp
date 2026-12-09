// custom-issue-messages.test.ts — every schema that names its own issue message still reports it
// (plan 02 §5 bounds, plan 07 tool inputs). The messages moved from zod's deprecated `message`
// parameter to `error` (typescript-eslint 8.75's no-deprecated reports the old one); zod maps one
// onto the other, so each refusal must read exactly as before. Covers the sites no other test pins.
import { describe, expect, it } from "vitest";
import type { z } from "zod/v4";
import {
  INVALID_KEY_MESSAGE,
  boundedTextSchema,
  gsisIdSchema,
  leagueKeySchema,
  logIdSchema,
  playerKeySchema,
  playerKeysSchema,
  playerSelectorSchema,
  requestIdSchema,
  searchQuerySchema,
  teamKeySchema,
} from "../../src/mcp/bounds.js";
import { recSubjectSchema } from "../../src/mcp/envelope.js";
import { getSchedule } from "../../src/mcp/tools/datasets.js";
import { getLeague, listTransactions } from "../../src/mcp/tools/league.js";
import { listPlayers } from "../../src/mcp/tools/players.js";
import { analyzeRetrospective } from "../../src/mcp/tools/reclog.js";
import { getPlayerStats } from "../../src/mcp/tools/roster.js";
import { leagueSchema } from "../../src/providers/manual/schema.js";

interface Found {
  message: string;
  path: string;
}

/** Every issue's message and path, unions' inner issues included. */
function issues(schema: z.ZodType, input: unknown): Found[] {
  const r = schema.safeParse(input);
  expect(r.success, JSON.stringify(input)).toBe(false);
  const out: Found[] = [];
  const walk = (list: readonly z.core.$ZodIssue[], prefix: PropertyKey[]) => {
    for (const i of list) {
      const p = [...prefix, ...i.path];
      out.push({ message: i.message, path: p.map(String).join(".") });
      if (i.code === "invalid_union") for (const branch of i.errors) walk(branch, p);
    }
  };
  walk(r.error?.issues ?? [], []);
  return out;
}

const P1 = "461.p.7200";
const P2 = "461.p.7201";
const GSIS = "00-0012345";

describe("custom issue messages", () => {
  it.each([
    ["league key", leagueKeySchema],
    ["team key", teamKeySchema],
    ["player key", playerKeySchema],
    ["gsis id", gsisIdSchema],
    ["log id", logIdSchema],
    ["request id", requestIdSchema],
  ])("a malformed %s reads INVALID_KEY", (_, schema) => {
    expect(issues(schema, "not a key").map((i) => i.message)).toContain(INVALID_KEY_MESSAGE);
  });

  it("an over-long key reads INVALID_KEY only, never a length message", () => {
    for (const schema of [leagueKeySchema, teamKeySchema, playerKeySchema, logIdSchema]) {
      const messages = new Set(issues(schema, "9".repeat(200)).map((i) => i.message));
      expect(messages).toEqual(new Set([INVALID_KEY_MESSAGE]));
    }
  });

  it("repeated player keys or gsis ids read duplicate_keys", () => {
    expect(issues(playerKeysSchema, [P1, P1]).map((i) => i.message)).toEqual(["duplicate_keys"]);
    expect(issues(playerKeysSchema, [P1, P2, P1]).map((i) => i.message)).toEqual([
      "duplicate_keys",
    ]);
    expect(
      issues(playerSelectorSchema, { gsis_ids: [GSIS, GSIS] }).map((i) => i.message),
    ).toContain("duplicate_keys");
  });

  it("invisible text reads unprintable_characters", () => {
    expect(issues(searchQuerySchema, "a​b").map((i) => i.message)).toEqual([
      "unprintable_characters",
    ]);
    expect(issues(boundedTextSchema(20), "note‮").map((i) => i.message)).toEqual([
      "unprintable_characters",
    ]);
  });

  it("a rec subject with a malformed player key or gsis id reads INVALID_KEY", () => {
    const subject = { gsis_id: null, nfl_team: null, role: "start", slot: null };
    expect(
      issues(recSubjectSchema, { ...subject, player_key: "nope" }).map((i) => i.message),
    ).toContain(INVALID_KEY_MESSAGE);
    expect(
      new Set(
        issues(recSubjectSchema, { ...subject, player_key: "9".repeat(80) }).map((i) => i.message),
      ),
    ).toEqual(new Set([INVALID_KEY_MESSAGE]));
    expect(
      issues(recSubjectSchema, { ...subject, player_key: null, gsis_id: "00-12" }).map(
        (i) => i.message,
      ),
    ).toContain(INVALID_KEY_MESSAGE);
  });

  it.each([
    ["ff_get_schedule weeks", getSchedule.input, { weeks: [3, 3] }, "weeks"],
    ["ff_get_league include", getLeague.input, { include: ["rules", "rules"] }, "include"],
    ["ff_list_transactions types", listTransactions.input, { types: ["add", "add"] }, "types"],
    [
      "ff_analyze_retrospective kinds",
      analyzeRetrospective.input,
      { kinds: ["lineup", "lineup"] },
      "kinds",
    ],
  ])("a repeated value in %s reads duplicate_values at its field", (_, schema, input, field) => {
    expect(issues(schema, input)).toContainEqual({ message: "duplicate_values", path: field });
  });

  it("waiver or pending-trade transactions without a team read team_key_required", () => {
    for (const t of ["waiver", "pending_trade"]) {
      expect(issues(listTransactions.input, { types: [t] })).toEqual([
        { message: "team_key_required", path: "team_key" },
      ]);
    }
    expect(listTransactions.input.safeParse({ types: ["add"] }).success).toBe(true);
  });

  it("sort_week without sort_type week reads sort_week_needs_week_type", () => {
    expect(issues(listPlayers.input, { sort_week: 3 })).toEqual([
      { message: "sort_week_needs_week_type", path: "sort_week" },
    ]);
    expect(listPlayers.input.safeParse({ sort_week: 3, sort_type: "week" }).success).toBe(true);
  });

  it("week stats without a week read week_required", () => {
    expect(issues(getPlayerStats.input, { player_keys: [P1], type: "week" })).toEqual([
      { message: "week_required", path: "week" },
    ]);
    expect(getPlayerStats.input.safeParse({ player_keys: [P1], type: "season" }).success).toBe(
      true,
    );
  });

  it("a league file's league key that is not a slug reads the slug rule", () => {
    const league = { name: "Example League", season: 2026, num_teams: 10 };
    expect(leagueSchema.safeParse({ ...league, key: "example-league" }).success).toBe(true);
    for (const key of ["Example", "-league", "league-", "a_b"]) {
      expect(issues(leagueSchema, { ...league, key })).toContainEqual({
        message: "must be lowercase letters, digits and inner hyphens",
        path: "key",
      });
    }
  });
});
