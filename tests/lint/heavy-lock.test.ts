// heavy-lock.test.ts — scripts/dev/heavy-lock.sh, the wrapper heavy jobs run through
// (CONTRIBUTING.md § Workflow). Jobs in one checkout share node_modules/, dist/ and coverage/:
// a job that rewrites them runs alone (exclusive), jobs that only read run together (shared), and
// nothing waits for another checkout or worktree; a free-memory check is the one machine-wide part.
// Every case runs the real script with HEAVY_LOCK_DIR in a temp dir and stand-in commands first on
// PATH (npm, npx, tsc, vitest… are a POSIX sh script that records how it ran, then holds until the
// test writes its release file; fnm behaves as fnm 1.39 does; some cases put a `ps` that fails or
// holds first), so no real install or build ever runs. Synchronisation is on files the stand-ins
// and the wrapper write (started markers, the wrapper's own lines, the HEAVY_LOCK_TEST_GATE seam),
// never on fixed sleeps; every process a case starts is killed with its process group afterwards,
// and a stand-in that holds ends by itself once the test process that started it is gone
// (FAKE_OWNER), so an interrupted run leaves no process behind for a wrapper to wait on.
// scripts/dev/with-node.sh is tested here too: it must leave no process between caller and command.
// The claim files are part of the contract read here: <lock>/shared/<pid> and
// <lock>/exclusive/<pid>, one per running wrapper, holding `start <the wrapper's start time>`,
// `cmd <the command>` and, once the job runs, `job <pid> <its start time>`.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ROOT, tempDir } from "./helpers.js";

const SCRIPT = path.join(ROOT, "scripts", "dev", "heavy-lock.sh");
const WITH_NODE_SCRIPT = path.join(ROOT, "scripts", "dev", "with-node.sh");
const HAS_ZSH = existsSync("/bin/zsh") || spawnSync("zsh", ["-c", "true"]).status === 0;
const REAL_PS = spawnSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).stdout.trim();
const SIGNALS = { INT: 2, TERM: 15, HUP: 1 } as const;
type Sig = keyof typeof SIGNALS;
type Env = Record<string, string | undefined>; // undefined removes the variable

/**
 * The stand-in for every command the wrapper may run. It logs `start <name> <HEAVY_LOCK_MODE>`,
 * writes its argv NUL-separated to <name>.args and stdin to <name>.stdin (FAKE_STDIN=1), touches
 * <name>.started, logs any INT/TERM/HUP it gets (FAKE_ON_SIGNAL=die: then dies of it), holds until
 * <name>.release exists (FAKE_HOLD=1), runs FAKE_THEN in sh (a nested call) and logs its status,
 * logs `end <name>` and exits FAKE_EXIT. A hold ends with exit 1, logging nothing more, once the
 * case's directory or the process FAKE_OWNER names is gone, or after about 60 s: it ignores
 * signals by design, so nothing else would end it if the run were interrupted.
 */
const FAKE = `#!/bin/sh
n=\${FAKE_NAME:-$(basename "$0")}
d=$FAKE_DIR
echo "start $n \${HEAVY_LOCK_MODE:-unset}" >> "$d/log"
printf '%s\\0' "$@" > "$d/$n.args"
if [ "\${FAKE_STDIN:-}" = 1 ]; then cat > "$d/$n.stdin"; fi
for s in INT TERM HUP; do
  if [ "\${FAKE_ON_SIGNAL:-}" = die ]; then
    trap "echo 'got $s '\\"\\$n\\" >> \\"\\$d/log\\"; trap - $s; kill -$s \\$\\$" $s
  else
    trap "echo 'got $s '\\"\\$n\\" >> \\"\\$d/log\\"" $s
  fi
done
: > "$d/$n.started"
if [ -n "\${FAKE_HOLD:-}" ]; then
  i=0
  while [ ! -e "$d/$n.release" ]; do
    [ -d "$d" ] || exit 1
    [ -z "\${FAKE_OWNER:-}" ] || kill -0 "$FAKE_OWNER" 2>/dev/null || exit 1
    i=$((i + 1)); [ "$i" -le 1200 ] || exit 1
    sleep 0.05
  done
fi
if [ -n "\${FAKE_THEN:-}" ]; then
  then_cmd=$FAKE_THEN
  unset FAKE_THEN FAKE_NAME FAKE_HOLD
  sh -c "$then_cmd"
  echo "inner $n $?" >> "$d/log"
fi
echo "end $n" >> "$d/log"
exit "\${FAKE_EXIT:-0}"
`;
/** The documented prefix with-node.sh hands its place to the command (exec), as the real one does. */
const WITH_NODE = `#!/bin/sh\nexec "$@"\n`;
/**
 * `fnm exec [options] [--] <cmd>` as fnm 1.39 behaves: it logs its argv to fnm.log, runs <cmd> as a
 * CHILD with <FAKE_DIR>/node-bin first on PATH, waits for it, and dies of INT, TERM or HUP without
 * passing the signal on (FAKE_FNM_FAIL=1: fails before running anything).
 */
const FNM = `#!${process.execPath}
const cp = process.getBuiltinModule("node:child_process");
const fs = process.getBuiltinModule("node:fs");
const os = process.getBuiltinModule("node:os");
const d = process.env.FAKE_DIR;
fs.appendFileSync(d + "/fnm.log", process.argv.slice(2).join(" ") + "\\n");
if (process.env.FAKE_FNM_FAIL === "1") {
  process.stderr.write("fnm: cannot use that version\\n");
  process.exit(1);
}
const a = process.argv.slice(3);
while (a.length > 0 && a[0].startsWith("-")) if (a.shift() === "--") break;
const c = cp.spawn(a[0], a.slice(1), {
  stdio: "inherit",
  env: { ...process.env, PATH: d + "/node-bin:" + process.env.PATH },
});
c.on("error", () => process.exit(127));
c.on("exit", (code, sig) => process.exit(code ?? 128 + (os.constants.signals[sig] ?? 0)));
`;
/** A `ps` that cannot run, as under a sandbox that refuses to exec it. */
const PS_FAILS = `#!/bin/sh\necho "ps: Operation not permitted" >&2\nexit 71\n`;
/** A `ps` that rejects these options and exits 1, the status a real `ps` gives for no such pid. */
const PS_EXIT1 = `#!/bin/sh\necho "ps: unrecognized option" >&2\nexit 1\n`;
/**
 * The real `ps`, except that a call about FAKE_PS_PID holds until <FAKE_DIR>/ps.release exists
 * (ending as the stand-in's hold does).
 */
const PS_HOLDS = `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "\${FAKE_PS_PID:-}" ]; then
    : > "$FAKE_DIR/ps.reached"
    i=0
    while [ ! -e "$FAKE_DIR/ps.release" ]; do
      [ -d "$FAKE_DIR" ] || exit 1
      [ -z "\${FAKE_OWNER:-}" ] || kill -0 "$FAKE_OWNER" 2>/dev/null || exit 1
      i=$((i + 1)); [ "$i" -le 3000 ] || exit 1
      sleep 0.02
    done
  fi
done
exec "$FAKE_REAL_PS" "$@"
`;
const STAND_INS = [
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "bun",
  "tsc",
  "vitest",
  "eslint",
  "prettier",
  "node",
  "make",
  "argdump",
];

/**
 * Every package.json script with the body it was classified from (the wrapper must agree). A new
 * script, or a changed body, fails here until someone has read it and classified it again.
 */
const SCRIPT_MODES: Record<string, [body: string, mode: "shared" | "exclusive"]> = {
  build: ["tsc -p tsconfig.build.json", "exclusive"], // rewrites dist/
  typecheck: ["tsc --noEmit -p tsconfig.json", "shared"],
  lint: ["eslint --max-warnings=0 .", "shared"], // no --fix
  format: ["prettier --write .", "exclusive"], // rewrites the sources other jobs read
  "format:check": ["prettier --check .", "shared"],
  test: ["vitest run --project unit", "shared"], // no coverage
  "test:coverage": ["vitest run --project unit --coverage", "exclusive"], // writes coverage/
  "test:process": ["vitest run --project process", "shared"], // spawns node dist/cli.js: reads dist/
  "test:all": ["vitest run", "shared"], // no coverage
  "check:no-scripts": ["node scripts/ci/check-no-scripts.mjs", "shared"],
  "check:licenses": ["node scripts/ci/check-licenses.mjs", "shared"],
  "check:runtime-tree": ["node scripts/ci/check-runtime-tree.mjs", "shared"],
  "check:coverage": ["node scripts/ci/check-coverage.mjs", "shared"], // reads coverage/
  "pack:scan": ["node scripts/ci/scan-tarball.mjs", "shared"], // npm pack --dry-run: reads dist/
  smoke: ["node tests/smoke/run-smoke.mjs", "shared"], // spawns node dist/cli.js
  "build:skills": ["node scripts/skills/build-skills.mjs", "exclusive"], // rewrites skills/
  "check:skills": [
    "node scripts/skills/build-skills.mjs --check && node scripts/skills/check-skills.mjs",
    "shared", // --check writes nothing
  ],
};

interface Box {
  dir: string;
  bin: string;
  lock: string;
  fake: string;
  env: (extra?: Env) => NodeJS.ProcessEnv;
  /** A directory holding one stand-in `ps`, to put first on a run's PATH. */
  psBin: (body: string) => string;
}
interface Run {
  child: ChildProcess;
  err: () => string;
  /** Settles once the wrapper has exited and its stdio has closed (a job it left keeps stderr open). */
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Settles once the wrapper process has exited. */
  gone: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  code: () => number | null | undefined;
}

let box: (Box & { cleanup: () => void; runs: Run[] }) | undefined;
afterEach(() => {
  if (box === undefined) return;
  for (const r of box.runs) {
    try {
      // the wrapper leads its group and its job is in it; a job can outlive its wrapper (a case
      // kills the wrapper alone, or gives up waiting for a process that ignores a signal), so the
      // group is killed even when the wrapper has exited
      process.kill(-r.child.pid!, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  box.cleanup();
  box = undefined;
});

function setup(): Box & { cleanup: () => void; runs: Run[] } {
  const t = tempDir("ff-heavy-lock-");
  const bin = path.join(t.dir, "bin");
  const lock = path.join(t.dir, "lock");
  const fake = path.join(t.dir, "fake");
  mkdirSync(bin);
  mkdirSync(fake);
  const put = (name: string, body: string) => {
    writeFileSync(path.join(bin, name), body);
    chmodSync(path.join(bin, name), 0o755);
  };
  for (const n of STAND_INS) put(n, FAKE);
  put("with-node.sh", WITH_NODE);
  put("fnm", FNM);
  const base: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^(HEAVY_LOCK_|FAKE_|UPDATE_|MAX_WAIT_S$)/.test(k)) base[k] = v;
  }
  const env = (extra: Env = {}): NodeJS.ProcessEnv => {
    const e: Env = {
      ...base,
      HOME: t.dir,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      HEAVY_LOCK_DIR: lock,
      HEAVY_LOCK_POLL_S: "0.05",
      HEAVY_LOCK_MEM_POLL_S: "0.05",
      HEAVY_LOCK_MIN_FREE_PCT: "0", // the gate never waits unless a case turns it on
      MAX_WAIT_S: "15", // a broken case ends instead of hanging
      FAKE_DIR: fake,
      FAKE_REAL_PS: REAL_PS,
      FAKE_OWNER: String(process.pid), // a hold ends once this test process is gone
      ...extra,
    };
    return Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined));
  };
  let psBins = 0;
  const psBin = (body: string) => {
    const d = path.join(t.dir, `psbin${String(++psBins)}`);
    mkdirSync(d);
    writeFileSync(path.join(d, "ps"), body);
    chmodSync(path.join(d, "ps"), 0o755);
    return `${d}${path.delimiter}${bin}${path.delimiter}${process.env.PATH ?? ""}`;
  };
  box = { dir: t.dir, bin, lock, fake, env, psBin, cleanup: t.cleanup, runs: [] };
  return box;
}

/** Starts the wrapper (its own process group, so cleanup can kill the job with it). */
function run(b: Box & { runs: Run[] }, args: string[], extra: Env = {}, script = SCRIPT): Run {
  const child = spawn(script, args, {
    cwd: b.dir,
    env: b.env(extra),
    detached: true,
    stdio: ["pipe", "ignore", "pipe"],
  });
  let err = "";
  let code: number | null | undefined;
  child.stderr.on("data", (d: Buffer) => (err += d.toString()));
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on("close", (c, s) => {
      code = c;
      resolve({ code: c, signal: s });
    });
  });
  const gone = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on("exit", (c, s) => {
      resolve({ code: c, signal: s });
    });
  });
  child.stdin.end();
  const r: Run = { child, err: () => err, exit, gone, code: () => code };
  b.runs.push(r);
  return r;
}

/** Classifies without running anything: `<mode>\t<reason>\t<lock dir>\t<settings>`. */
function dryRun(b: Box, args: string[], extra: Env = {}) {
  const r = spawnSync(SCRIPT, args, {
    cwd: b.dir,
    env: b.env({ HEAVY_LOCK_DRY_RUN: "1", ...extra }),
    encoding: "utf8",
    timeout: 10_000,
  });
  const [mode = "", reason = "", lock = "", settings = ""] = r.stdout.trim().split("\t");
  return { status: r.status, mode, reason, lock, settings, stderr: r.stderr };
}

async function waitFor(what: string, ok: () => boolean, ms = 8_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}
async function exited(r: Run, ms = 8_000, how: "exit" | "gone" = "exit") {
  let out: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  void r[how].then((v) => (out = v));
  await waitFor("the wrapper to exit", () => out !== undefined, ms);
  return out!;
}
const started = (b: Box, name: string) => existsSync(path.join(b.fake, `${name}.started`));
const release = (b: Box, name: string) => {
  writeFileSync(path.join(b.fake, `${name}.release`), "");
};
const log = (b: Box) => {
  const f = path.join(b.fake, "log");
  return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n") : [];
};
const claims = (b: Box, kind: "shared" | "exclusive") => {
  const d = path.join(b.lock, kind);
  return existsSync(d) ? readdirSync(d) : [];
};
const claimText = (b: Box, kind: "shared" | "exclusive", pid: number | undefined) => {
  const f = path.join(b.lock, kind, String(pid));
  return existsSync(f) ? readFileSync(f, "utf8") : "";
};
const waiting = (r: Run) => () => r.err().includes("heavy-lock: waiting");
/** A pid that is certainly dead: a process that has already exited. */
const deadPid = () => Number(spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout);
/** The test seam HEAVY_LOCK_TEST_GATE: the wrapper holds before filing its claim until it exists. */
const gateAt = (b: Box, name: string) => {
  const g = path.join(b.dir, `${name}.gate`);
  return {
    env: { HEAVY_LOCK_TEST_GATE: g },
    reached: () => existsSync(`${g}.reached`),
    open: () => {
      writeFileSync(g, "");
    },
  };
};

it("zsh is installed where CI runs this suite (the wrapper is a zsh script)", () => {
  if (process.env.CI === "true") expect(HAS_ZSH).toBe(true);
});

describe.skipIf(!HAS_ZSH)("scripts/dev/heavy-lock.sh: which jobs take turns", () => {
  it("classifies every package.json script explicitly, from its body (a new or changed script fails here)", () => {
    const b = setup();
    const scripts = (
      JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
        scripts: Record<string, string>;
      }
    ).scripts;
    expect(
      Object.fromEntries(Object.entries(SCRIPT_MODES).map(([name, [body]]) => [name, body])),
    ).toEqual(scripts);
    for (const [name, [, mode]] of Object.entries(SCRIPT_MODES)) {
      const r = dryRun(b, ["npm", "run", name]);
      expect(r.status, name).toBe(0);
      expect(r.mode, name).toBe(mode);
      expect(r.reason, name).not.toMatch(/unclassified/);
    }
  });

  it.each([
    // installs, updates and removals rewrite node_modules: any package manager
    [["npm", "ci"], "exclusive"],
    [["npm", "install"], "exclusive"],
    [["npm", "i", "left-pad"], "exclusive"],
    [["npm", "add", "left-pad"], "exclusive"],
    [["npm", "uninstall", "left-pad"], "exclusive"],
    [["npm", "rm", "left-pad"], "exclusive"],
    [["npm", "update"], "exclusive"],
    [["npm", "up"], "exclusive"],
    [["npm", "rebuild"], "exclusive"],
    [["npm", "dedupe"], "exclusive"],
    [["npm", "prune"], "exclusive"],
    [["npm", "link"], "exclusive"],
    [["pnpm", "install"], "exclusive"],
    [["yarn"], "exclusive"],
    [["yarn", "add", "left-pad"], "exclusive"],
    [["bun", "install"], "exclusive"],
    // scripts, by name and alias
    [["npm", "test"], "shared"],
    [["npm", "t"], "shared"],
    [["npm", "run", "test", "--", "tests/lint"], "shared"],
    [["npm", "--silent", "run", "lint"], "shared"],
    [["npm", "run", "-s", "typecheck"], "shared"],
    [["npm", "run-script", "smoke"], "shared"],
    [["pnpm", "run", "lint"], "shared"],
    [["npm", "run", "test:coverage"], "exclusive"],
    [["npm", "run", "nosuch"], "exclusive"],
    [["npm", "run"], "exclusive"],
    [["npm", "--prefix", "elsewhere", "run", "lint"], "exclusive"],
    [["npm", "run", "lint", "--", "--fix"], "exclusive"],
    [["npm", "test", "--", "-u"], "exclusive"],
    // an argument after -- that makes a read-only script write
    [["npm", "run", "format:check", "--", "-w"], "exclusive"],
    [["npm", "run", "typecheck", "--", "--noEmit", "false"], "exclusive"],
    [["npm", "run", "typecheck", "--", "--incremental"], "exclusive"],
    [["npm", "run", "typecheck", "--", "--build"], "exclusive"],
    [["npm", "run", "lint", "--", "--init"], "exclusive"],
    // tools called directly or through npx, npm exec or npm x
    [["tsc", "--noEmit", "-p", "tsconfig.json"], "shared"],
    [["tsc", "--noEmit", "true", "-p", "tsconfig.json"], "shared"],
    [["npx", "tsc", "--noEmit"], "shared"],
    [["npm", "x", "tsc", "--noEmit"], "shared"],
    [["tsc", "-p", "tsconfig.build.json"], "exclusive"],
    [["npx", "tsc", "--noEmit", "false"], "exclusive"], // tsc reads `false` as the flag's value
    [["tsc", "--noEmit", "-p", "tsconfig.json", "--noEmit", "false"], "exclusive"],
    [["tsc", "--noEmit", "--incremental"], "exclusive"],
    [["tsc", "--noEmit", "-i"], "exclusive"],
    [["tsc", "--noEmit", "--init"], "exclusive"], // writes tsconfig.json
    [["tsc", "-b"], "exclusive"],
    [["vitest", "run", "tests/lint"], "shared"],
    [["npx", "vitest", "run"], "shared"],
    [["npx", "--yes", "vitest", "run"], "shared"],
    [["npm", "exec", "--", "vitest", "run"], "shared"],
    [["vitest"], "exclusive"],
    [["npx", "eslint", "."], "shared"],
    [["npx", "eslint", "--fix", "."], "exclusive"],
    [["npx", "eslint", "--init"], "exclusive"], // a wizard that installs packages
    [["npx", "prettier", "--check", "."], "shared"],
    [["npx", "prettier", "-c", "."], "shared"],
    [["npx", "prettier", "--write", "."], "exclusive"],
    [["npx", "prettier", "--check", "-w", "."], "exclusive"], // -w is --write
    [["npx", "prettier", "-c", "-w", "."], "exclusive"],
    [["npx", "prettier", "-l", "-w", "."], "exclusive"],
    [["npx", "prettier", "."], "exclusive"],
    [["yarn", "run", "lint"], "shared"],
    [["bun", "run", "typecheck"], "shared"],
    // anything else is unknown, so it runs alone
    [["node", "scripts/ci/check-coverage.mjs"], "exclusive"],
    [["make"], "exclusive"],
    [["sh", "-c", "npm test"], "exclusive"],
  ] as [string[], string][])("%j is %s", (args, mode) => {
    const r = dryRun(setup(), args);
    expect(r.status).toBe(0);
    expect(r.mode).toBe(mode);
  });

  it.each([
    [["with-node.sh", "npm", "test"], "shared"],
    [["with-node.sh", "npm", "ci"], "exclusive"],
    [["scripts/dev/with-node.sh", "npm", "run", "test:process"], "shared"],
    [["scripts/dev/with-node.sh", "npm", "run", "build"], "exclusive"],
    [["env", "FOO=1", "npm", "test"], "shared"],
    [["env", "-u", "FOO", "npm", "run", "lint"], "shared"],
    [["env", "-i", "PATH=/bin", "npm", "run", "build"], "exclusive"],
    [["fnm", "exec", "--using=24", "--", "npm", "test"], "shared"],
    [["fnm", "exec", "--using=24", "--", "npm", "install"], "exclusive"],
    [["fnm", "exec", "--using", "24", "--", "npm", "test"], "shared"],
    [["fnm", "exec", "--using", "24", "--log-level", "quiet", "npm", "test"], "shared"],
    [["fnm", "exec", "--using", "24", "--", "npm", "ci"], "exclusive"],
    [["with-node.sh", "env", "A=1", "npx", "vitest", "run"], "shared"],
    [["heavy-lock.sh", "with-node.sh", "npm", "run", "smoke"], "shared"],
  ] as [string[], string][])("sees through the wrapper prefix in %j: %s", (args, mode) => {
    expect(dryRun(setup(), args).mode).toBe(mode);
  });

  it.each([
    [["npm", "test", "--", "--coverage"]],
    [["npm", "run", "test", "--", "--coverage"]],
    [["npm", "run", "test:all", "--", "--coverage.enabled=true"]],
    [["with-node.sh", "npm", "test", "--", "--coverage"]],
    [["npx", "vitest", "run", "--coverage"]],
    [["vitest", "run", "--project", "unit", "--coverage.reporter=json"]],
  ])("a --coverage argument anywhere, after -- too, is exclusive: %j", (args) => {
    const r = dryRun(setup(), args);
    expect(r.mode).toBe("exclusive");
    expect(r.reason).toContain("--coverage");
  });

  it.each([
    [["env", "UPDATE_GOLDEN=1", "npx", "vitest", "run"], {}],
    [["with-node.sh", "env", "UPDATE_EVALS=1", "npx", "vitest", "run", "tests/backtest"], {}],
    [["with-node.sh", "npx", "vitest", "run", "tests/backtest"], { UPDATE_EVALS: "1" }],
    [["npm", "test"], { UPDATE_GOLDEN: "1" }],
  ] as [string[], Env][])(
    "a test regeneration switch (UPDATE_*) makes the job exclusive: it rewrites files other jobs read (%j %j)",
    (args, env) => {
      const r = dryRun(setup(), args, env);
      expect(r.mode).toBe("exclusive");
      expect(r.reason).toMatch(/UPDATE_(EVALS|GOLDEN)=1/);
    },
  );

  it("an empty UPDATE_* variable changes nothing", () => {
    const b = setup();
    expect(dryRun(b, ["npm", "test"], { UPDATE_EVALS: "" }).mode).toBe("shared");
    expect(dryRun(b, ["env", "UPDATE_GOLDEN=", "npm", "test"]).mode).toBe("shared");
  });

  it("HEAVY_LOCK_EXCLUSIVE=1 makes any job exclusive", () => {
    const b = setup();
    expect(dryRun(b, ["npm", "test"]).mode).toBe("shared");
    expect(dryRun(b, ["npm", "test"], { HEAVY_LOCK_EXCLUSIVE: "1" }).mode).toBe("exclusive");
  });

  it("the defaults: waits end after 5400 s (after a signal, 60 s), polls every 1 s (memory 10 s), the memory gate is 10 % for at most 1800 s", () => {
    const b = setup();
    const r = dryRun(b, ["npm", "test"], {
      MAX_WAIT_S: undefined,
      HEAVY_LOCK_POLL_S: undefined,
      HEAVY_LOCK_MEM_POLL_S: undefined,
      HEAVY_LOCK_MIN_FREE_PCT: undefined,
    });
    expect(r.settings).toBe(
      "MAX_WAIT_S=5400 HEAVY_LOCK_POLL_S=1 HEAVY_LOCK_MIN_FREE_PCT=10 HEAVY_LOCK_MEM_WAIT_S=1800 HEAVY_LOCK_MEM_POLL_S=10 HEAVY_LOCK_SIGNAL_WAIT_S=60",
    );
    expect(dryRun(b, ["npm", "test"], { MAX_WAIT_S: "7" }).settings).toMatch(/^MAX_WAIT_S=7 /);
  });

  it("the lock is this checkout's own (its git dir), one per worktree; dev.heavyLockDir is ignored", () => {
    const b = setup();
    const repo = path.join(b.dir, "repo");
    const git = (args: string[], cwd = repo) =>
      spawnSync("git", args, {
        cwd,
        encoding: "utf8",
        env: { ...b.env(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      });
    mkdirSync(path.join(repo, "scripts", "dev"), { recursive: true });
    copyFileSync(SCRIPT, path.join(repo, "scripts", "dev", "heavy-lock.sh"));
    expect(git(["init", "-q", "-b", "main"]).status).toBe(0);
    writeFileSync(path.join(repo, "a.txt"), "a\n");
    git(["add", "a.txt"]);
    const c = git([
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "-qm",
      "a",
    ]);
    expect(c.status, c.stderr).toBe(0);
    git(["config", "dev.heavyLockDir", path.join(b.dir, "shared-elsewhere")]);
    expect(git(["worktree", "add", "-q", path.join(b.dir, "wt")]).status).toBe(0);
    mkdirSync(path.join(b.dir, "wt", "scripts", "dev"), { recursive: true });
    copyFileSync(SCRIPT, path.join(b.dir, "wt", "scripts", "dev", "heavy-lock.sh"));
    const where = (checkout: string) => {
      const r = spawnSync(path.join(checkout, "scripts", "dev", "heavy-lock.sh"), ["npm", "ci"], {
        cwd: b.dir,
        encoding: "utf8",
        env: { ...b.env({ HEAVY_LOCK_DRY_RUN: "1", HEAVY_LOCK_DIR: "" }) },
      });
      return r.stdout.trim().split("\t")[2];
    };
    expect(where(repo)).toBe(path.join(repo, ".git", "heavy-lock"));
    expect(where(path.join(b.dir, "wt"))).toBe(
      path.join(repo, ".git", "worktrees", "wt", "heavy-lock"),
    );
    expect(dryRun(b, ["npm", "ci"]).lock).toBe(b.lock); // HEAVY_LOCK_DIR overrides
  });
});

describe.skipIf(!HAS_ZSH)("scripts/dev/heavy-lock.sh: the per-checkout lock", () => {
  it("two shared jobs run together, each seeing HEAVY_LOCK_MODE=shared", async () => {
    const b = setup();
    const a = run(b, ["npm", "test"], { FAKE_NAME: "a", FAKE_HOLD: "1" });
    const c = run(b, ["with-node.sh", "npm", "run", "lint"], { FAKE_NAME: "c", FAKE_HOLD: "1" });
    await waitFor("both shared jobs to start", () => started(b, "a") && started(b, "c"));
    expect(claims(b, "shared")).toHaveLength(2);
    release(b, "a");
    release(b, "c");
    expect((await exited(a)).code).toBe(0);
    expect((await exited(c)).code).toBe(0);
    expect(log(b)).toEqual(expect.arrayContaining(["start a shared", "start c shared"]));
    expect(claims(b, "shared")).toEqual([]);
  });

  it("an exclusive job waits for running shared jobs, and shared jobs wait for it", async () => {
    const b = setup();
    const s1 = run(b, ["npm", "test"], { FAKE_NAME: "s1", FAKE_HOLD: "1" });
    await waitFor("s1 to start", () => started(b, "s1"));
    const x = run(b, ["npm", "run", "build"], { FAKE_NAME: "x", FAKE_HOLD: "1" });
    await waitFor("x to wait", waiting(x));
    expect(started(b, "x")).toBe(false);
    release(b, "s1");
    await waitFor("x to start", () => started(b, "x"));
    const s2 = run(b, ["npm", "run", "smoke"], { FAKE_NAME: "s2", FAKE_HOLD: "1" });
    await waitFor("s2 to wait", waiting(s2));
    expect(started(b, "s2")).toBe(false);
    release(b, "x");
    await waitFor("s2 to start", () => started(b, "s2"));
    release(b, "s2");
    for (const r of [s1, x, s2]) expect((await exited(r)).code).toBe(0);
    expect(log(b)).toEqual([
      "start s1 shared",
      "end s1",
      "start x exclusive",
      "end x",
      "start s2 shared",
      "end s2",
    ]);
  });

  it("an exclusive job waits for another exclusive job", async () => {
    const b = setup();
    const x1 = run(b, ["npm", "ci"], { FAKE_NAME: "x1", FAKE_HOLD: "1" });
    await waitFor("x1 to start", () => started(b, "x1"));
    const x2 = run(b, ["npm", "run", "test:coverage"], { FAKE_NAME: "x2", FAKE_HOLD: "1" });
    await waitFor("x2 to wait", waiting(x2));
    expect(started(b, "x2")).toBe(false);
    release(b, "x1");
    await waitFor("x2 to start", () => started(b, "x2"));
    release(b, "x2");
    for (const r of [x1, x2]) expect((await exited(r)).code).toBe(0);
    expect(log(b)).toEqual(["start x1 exclusive", "end x1", "start x2 exclusive", "end x2"]);
  });

  it("a waiting exclusive job holds back new shared jobs (no writer starvation)", async () => {
    const b = setup();
    const s1 = run(b, ["npm", "test"], { FAKE_NAME: "s1", FAKE_HOLD: "1" });
    await waitFor("s1 to start", () => started(b, "s1"));
    const x = run(b, ["npm", "run", "build"], { FAKE_NAME: "x", FAKE_HOLD: "1" });
    await waitFor("x to wait", waiting(x));
    expect(claims(b, "exclusive")).toEqual([String(x.child.pid)]); // filed before it waits
    const s2 = run(b, ["npm", "run", "lint"], { FAKE_NAME: "s2", FAKE_HOLD: "1" });
    await waitFor("s2 to wait", waiting(s2));
    expect(started(b, "s2")).toBe(false);
    release(b, "s1");
    await waitFor("x to start", () => started(b, "x"));
    expect(started(b, "s2")).toBe(false);
    release(b, "x");
    await waitFor("s2 to start", () => started(b, "s2"));
    release(b, "s2");
    for (const r of [s1, x, s2]) expect((await exited(r)).code).toBe(0);
    expect(log(b)).toEqual([
      "start s1 shared",
      "end s1",
      "start x exclusive",
      "end x",
      "start s2 shared",
      "end s2",
    ]);
  });

  it("claims left by dead pids are removed, shared and exclusive", async () => {
    const b = setup();
    const [d1, d2] = [deadPid(), deadPid()];
    mkdirSync(path.join(b.lock, "shared"), { recursive: true });
    mkdirSync(path.join(b.lock, "exclusive"), { recursive: true });
    writeFileSync(path.join(b.lock, "exclusive", String(d1)), "npm run build\n");
    writeFileSync(path.join(b.lock, "shared", String(d2)), "npm test\n");
    const s = run(b, ["npm", "test"], { FAKE_NAME: "s", MAX_WAIT_S: "3" });
    expect((await exited(s)).code).toBe(0);
    expect(claims(b, "exclusive")).toEqual([]);
    const x = run(b, ["npm", "run", "build"], { FAKE_NAME: "x", MAX_WAIT_S: "3" });
    expect((await exited(x)).code).toBe(0);
    expect(claims(b, "shared")).toEqual([]);
    expect(s.err() + x.err()).toContain(`removed a stale exclusive claim (pid ${String(d1)} `);
    expect(s.err() + x.err()).toContain(`removed a stale shared claim (pid ${String(d2)} `);
  });

  it("a claim whose pid now belongs to another process (after a reboot) is removed, whatever that process runs", async () => {
    const b = setup();
    // a live process with "heavy-lock" on its command line, started after the claim's wrapper
    // (it ends by itself once this test process is gone, or after about 30 s)
    const other = spawn(
      "sh",
      [
        "-c",
        'i=0; while kill -0 "$1" 2>/dev/null && [ "$i" -lt 600 ]; do sleep 0.05; i=$((i + 1)); done',
        "heavy-lock.sh",
        String(process.pid),
      ],
      { stdio: "ignore" },
    );
    try {
      mkdirSync(path.join(b.lock, "exclusive"), { recursive: true });
      writeFileSync(
        path.join(b.lock, "exclusive", String(other.pid)),
        "start Thu Jan  1 00:00:00 1970\ncmd npm ci\n",
      );
      const s = run(b, ["npm", "test"], { FAKE_NAME: "s", MAX_WAIT_S: "3" });
      expect((await exited(s)).code).toBe(0);
      expect(s.err()).toContain(`removed a stale exclusive claim (pid ${String(other.pid)} `);
      expect(claims(b, "exclusive")).toEqual([]);
    } finally {
      other.kill("SIGKILL");
    }
  });

  it("a wrapper started through a link with another name keeps its claim", async () => {
    const b = setup();
    const other = tempDir("ff-link-"); // nothing on the link's command line names the script
    try {
      const link = path.join(other.dir, "hl");
      symlinkSync(SCRIPT, link);
      const x1 = run(b, ["npm", "ci"], { FAKE_NAME: "x1", FAKE_HOLD: "1" }, link);
      await waitFor("x1 to start", () => started(b, "x1"));
      const x2 = run(b, ["npm", "run", "build"], { FAKE_NAME: "x2", FAKE_HOLD: "1" });
      await waitFor("x2 to wait", waiting(x2));
      expect(started(b, "x2")).toBe(false);
      expect(claims(b, "exclusive")).toEqual([String(x1.child.pid)]);
      release(b, "x1");
      await waitFor("x2 to start", () => started(b, "x2"));
      release(b, "x2");
      for (const r of [x1, x2]) expect((await exited(r)).code).toBe(0);
      expect(x2.err()).not.toContain("stale");
      expect(log(b)).toEqual(["start x1 exclusive", "end x1", "start x2 exclusive", "end x2"]);
    } finally {
      other.cleanup();
    }
  });

  it("a claim filed under one time zone and locale counts under another", async () => {
    const b = setup();
    const x1 = run(b, ["npm", "ci"], {
      FAKE_NAME: "x1",
      FAKE_HOLD: "1",
      TZ: "Asia/Kolkata",
      LC_ALL: "fr_FR.UTF-8",
    });
    await waitFor("x1 to start", () => started(b, "x1"));
    const x2 = run(b, ["npm", "run", "build"], {
      FAKE_NAME: "x2",
      FAKE_HOLD: "1",
      TZ: "America/New_York",
      LC_ALL: "C",
    });
    await waitFor("x2 to wait", waiting(x2));
    expect(started(b, "x2")).toBe(false);
    release(b, "x1");
    await waitFor("x2 to start", () => started(b, "x2"));
    release(b, "x2");
    for (const r of [x1, x2]) expect((await exited(r)).code).toBe(0);
    expect(x2.err()).not.toContain("stale");
  });

  it.each([
    ["cannot run (a sandbox: exit 71)", PS_FAILS],
    ["rejects its options (exit 1, as for no such pid)", PS_EXIT1],
  ])(
    "when ps %s, a live claim is never taken for stale; a pid with no process still frees its claim",
    async (_what, ps) => {
      const b = setup();
      const PATH = b.psBin(ps);
      const d = deadPid();
      mkdirSync(path.join(b.lock, "exclusive"), { recursive: true });
      writeFileSync(path.join(b.lock, "exclusive", String(d)), "start x\ncmd npm ci\n");
      const x1 = run(b, ["npm", "ci"], { FAKE_NAME: "x1", FAKE_HOLD: "1", PATH });
      await waitFor("x1 to start", () => started(b, "x1"));
      expect(x1.err()).toContain(`removed a stale exclusive claim (pid ${String(d)} `);
      const x2 = run(b, ["npm", "run", "build"], { FAKE_NAME: "x2", FAKE_HOLD: "1", PATH });
      await waitFor("x2 to wait", waiting(x2));
      expect(started(b, "x2")).toBe(false);
      release(b, "x1");
      await waitFor("x2 to start", () => started(b, "x2"));
      release(b, "x2");
      for (const r of [x1, x2]) expect((await exited(r)).code).toBe(0);
      expect(log(b)).toEqual(["start x1 exclusive", "end x1", "start x2 exclusive", "end x2"]);
    },
  );

  it("a claim records the wrapper's start, the command (one line, each argument quoted) and the job", async () => {
    const b = setup();
    const x = run(b, ["npm", "run", "build", "a b", "x\ny"], { FAKE_NAME: "x", FAKE_HOLD: "1" });
    await waitFor("x to start", () => started(b, "x"));
    await waitFor("the claim to name the job", () =>
      /^job \d+ /m.test(claimText(b, "exclusive", x.child.pid)),
    );
    const lines = claimText(b, "exclusive", x.child.pid).trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^start \S/);
    expect(lines[1]).toBe(`cmd npm run build 'a b' $'x\\ny'`);
    expect(lines[2]).toMatch(/^job \d+ \S/);
    const s = run(b, ["npm", "test"], { FAKE_NAME: "s", MAX_WAIT_S: "0.3" });
    expect((await exited(s)).code).toBe(75);
    expect(s.err()).toContain(`(exclusive): npm run build 'a b' $'x\\ny'`);
    release(b, "x");
    expect((await exited(x)).code).toBe(0);
  });

  it("SIGKILL to the wrapper alone: its job keeps the claim until the job itself has ended", async () => {
    const b = setup();
    const x1 = run(b, ["npm", "ci"], { FAKE_NAME: "x1", FAKE_HOLD: "1" });
    await waitFor("x1 to start", () => started(b, "x1"));
    await waitFor("the claim to name the job", () =>
      /^job \d+ /m.test(claimText(b, "exclusive", x1.child.pid)),
    );
    process.kill(x1.child.pid!, "SIGKILL"); // the wrapper only; its job runs on
    expect((await exited(x1, 8_000, "gone")).signal).toBe("SIGKILL");
    const x2 = run(b, ["npm", "run", "build"], { FAKE_NAME: "x2", FAKE_HOLD: "1" });
    await waitFor("x2 to wait", waiting(x2));
    expect(started(b, "x2")).toBe(false);
    expect(claims(b, "exclusive")).toContain(String(x1.child.pid));
    release(b, "x1");
    await waitFor("x2 to start", () => started(b, "x2"));
    expect(x2.err()).toContain(`removed a stale exclusive claim (pid ${String(x1.child.pid)} `);
    release(b, "x2");
    expect((await exited(x2)).code).toBe(0);
    expect(log(b)).toEqual(["start x1 exclusive", "end x1", "start x2 exclusive", "end x2"]);
  });

  it("a claim released normally while another job is checking it is not reported as stale", async () => {
    const b = setup();
    const x = run(b, ["npm", "run", "build"], { FAKE_NAME: "x", FAKE_HOLD: "1" });
    await waitFor("x to start", () => started(b, "x"));
    const PATH = b.psBin(PS_HOLDS); // s's look at x's pid holds until ps.release exists
    const s = run(b, ["npm", "test"], { FAKE_NAME: "s", PATH, FAKE_PS_PID: String(x.child.pid) });
    await waitFor("s to look at x's claim", () => existsSync(path.join(b.fake, "ps.reached")));
    release(b, "x");
    expect((await exited(x)).code).toBe(0); // x has removed its own claim
    writeFileSync(path.join(b.fake, "ps.release"), "");
    expect((await exited(s)).code).toBe(0);
    expect(s.err()).not.toContain("stale");
  });

  it.each([
    ["a shared job", ["npm", "test"]],
    ["an exclusive job", ["npm", "ci"]],
  ] as [string, string[]][])(
    "%s whose claim cannot be written ends at once (exit 73): its job never runs",
    async (_what, args) => {
      if (process.getuid?.() === 0) return; // root writes through any mode
      const b = setup();
      for (const kind of ["shared", "exclusive"]) {
        mkdirSync(path.join(b.lock, kind), { recursive: true });
        chmodSync(path.join(b.lock, kind), 0o555);
      }
      try {
        const r = run(b, args, { FAKE_NAME: "j" });
        expect((await exited(r)).code).toBe(73);
        expect(r.err()).toMatch(/heavy-lock: cannot file a claim in /);
        expect(started(b, "j")).toBe(false);
      } finally {
        for (const kind of ["shared", "exclusive"]) chmodSync(path.join(b.lock, kind), 0o755);
      }
    },
  );

  it("a lock directory that cannot be made ends the wrapper (exit 73), with a message of its own", async () => {
    const b = setup();
    writeFileSync(path.join(b.dir, "a-file"), "");
    const r = run(b, ["npm", "ci"], {
      FAKE_NAME: "j",
      HEAVY_LOCK_DIR: path.join(b.dir, "a-file", "lock"),
    });
    expect((await exited(r)).code).toBe(73);
    expect(r.err()).toMatch(/^heavy-lock: cannot make the lock directory /m);
    expect(started(b, "j")).toBe(false);
  });

  it("a shared job that files its claim just after an exclusive job started steps back (the check after filing)", async () => {
    const b = setup();
    const g = gateAt(b, "s");
    const s = run(b, ["npm", "test"], { FAKE_NAME: "s", ...g.env }); // saw no exclusive claim
    await waitFor("s to reach the gate", g.reached);
    const x = run(b, ["npm", "run", "build"], { FAKE_NAME: "x", FAKE_HOLD: "1" });
    await waitFor("x to start (s has filed nothing yet)", () => started(b, "x"));
    g.open();
    await waitFor("s to wait", waiting(s));
    expect(started(b, "s")).toBe(false);
    release(b, "x");
    for (const r of [x, s]) expect((await exited(r)).code).toBe(0);
    expect(log(b)).toEqual(["start x exclusive", "end x", "start s shared", "end s"]);
  });

  it("an exclusive job that files its claim just after another exclusive job started steps back (the check after filing)", async () => {
    const b = setup();
    const g = gateAt(b, "x1");
    const x1 = run(b, ["npm", "ci"], { FAKE_NAME: "x1", ...g.env }); // saw no exclusive claim
    await waitFor("x1 to reach the gate", g.reached);
    const x2 = run(b, ["npm", "run", "build"], { FAKE_NAME: "x2", FAKE_HOLD: "1" });
    await waitFor("x2 to start (x1 has filed nothing yet)", () => started(b, "x2"));
    g.open();
    await waitFor("x1 to wait", waiting(x1));
    expect(started(b, "x1")).toBe(false);
    release(b, "x2");
    for (const r of [x2, x1]) expect((await exited(r)).code).toBe(0);
    expect(log(b)).toEqual(["start x2 exclusive", "end x2", "start x1 exclusive", "end x1"]);
  });

  it("every wait is bounded: exit 75, naming the holder and its command", async () => {
    const b = setup();
    const x = run(b, ["npm", "run", "build"], { FAKE_NAME: "x", FAKE_HOLD: "1" });
    await waitFor("x to start", () => started(b, "x"));
    const s = run(b, ["npm", "test"], { FAKE_NAME: "s", MAX_WAIT_S: "0.5" });
    const x2 = run(b, ["npm", "ci"], { FAKE_NAME: "x2", MAX_WAIT_S: "0.5" });
    expect((await exited(s)).code).toBe(75);
    expect((await exited(x2)).code).toBe(75);
    for (const r of [s, x2]) {
      expect(r.err()).toContain(`pid ${String(x.child.pid)}`);
      expect(r.err()).toContain("npm run build");
    }
    expect(claims(b, "exclusive")).toEqual([String(x.child.pid)]); // the waiting jobs left none
    release(b, "x");
    expect((await exited(x)).code).toBe(0);
    // an exclusive job waiting for a shared one gives up too, and leaves no claim behind
    const s3 = run(b, ["npm", "test"], { FAKE_NAME: "s3", FAKE_HOLD: "1" });
    await waitFor("s3 to start", () => started(b, "s3"));
    const x3 = run(b, ["npm", "run", "build"], { FAKE_NAME: "x3", MAX_WAIT_S: "0.5" });
    expect((await exited(x3)).code).toBe(75);
    expect(x3.err()).toContain(`pid ${String(s3.child.pid)}`);
    expect(x3.err()).toContain("npm test");
    expect(claims(b, "exclusive")).toEqual([]);
    release(b, "s3");
    expect((await exited(s3)).code).toBe(0);
    for (const line of ["start s shared", "start x2 exclusive", "start x3 exclusive"])
      expect(log(b)).not.toContain(line);
  });

  it("passes the arguments, stdin and the exit status through exactly", async () => {
    const b = setup();
    const args = ["", "a b", "*", "$HOME", "line1\nline2", "--", "-x", "ü", `'"\\`];
    const child = spawn(SCRIPT, ["argdump", ...args], {
      cwd: b.dir,
      env: b.env({ FAKE_STDIN: "1", FAKE_EXIT: "7" }),
      stdio: ["pipe", "ignore", "pipe"],
    });
    child.stdin.end("from stdin\n");
    const code = await new Promise<number | null>((r) => child.on("close", r));
    expect(code).toBe(7);
    const got = readFileSync(path.join(b.fake, "argdump.args"), "utf8").split("\0").slice(0, -1);
    expect(got).toEqual(args);
    expect(readFileSync(path.join(b.fake, "argdump.stdin"), "utf8")).toBe("from stdin\n");
    const ok = spawnSync(SCRIPT, ["npm", "test"], { cwd: b.dir, env: b.env() });
    expect(ok.status).toBe(0);
  });

  it.each(Object.keys(SIGNALS) as Sig[])(
    "SIG%s to the wrapper reaches the job; the claim stays until the job exits; its status comes back",
    async (sig) => {
      const b = setup();
      const x = run(b, ["npm", "run", "build"], { FAKE_NAME: "j", FAKE_HOLD: "1", FAKE_EXIT: "7" });
      await waitFor("the job to start", () => started(b, "j"));
      x.child.kill(`SIG${sig}`);
      await waitFor(`the job to get SIG${sig}`, () => log(b).includes(`got ${sig} j`));
      expect(x.code()).toBeUndefined(); // the job is still running, so is the wrapper
      expect(claims(b, "exclusive")).toEqual([String(x.child.pid)]);
      release(b, "j");
      expect(await exited(x)).toEqual({ code: 7, signal: null });
      expect(claims(b, "exclusive")).toEqual([]);
    },
  );

  it.each(Object.keys(SIGNALS) as Sig[])(
    "a job that dies of SIG%s makes the wrapper exit 128 + the signal",
    async (sig) => {
      const b = setup();
      const s = run(b, ["npm", "test"], { FAKE_NAME: "j", FAKE_HOLD: "1", FAKE_ON_SIGNAL: "die" });
      await waitFor("the job to start", () => started(b, "j"));
      s.child.kill(`SIG${sig}`);
      expect(await exited(s)).toEqual({ code: 128 + SIGNALS[sig], signal: null });
      expect(log(b)).toContain(`got ${sig} j`);
      expect(log(b)).not.toContain("end j");
      expect(claims(b, "shared")).toEqual([]);
    },
  );

  it.each(Object.keys(SIGNALS) as Sig[])(
    "SIG%s through a prefix that runs its command as a child and dies of the signal without passing it on (fnm): the command gets it, and the claim stays until the command has exited",
    async (sig) => {
      const b = setup();
      const x = run(b, ["fnm", "exec", "--using=24", "--", "npm", "run", "build"], {
        FAKE_NAME: "j",
        FAKE_HOLD: "1",
        FAKE_EXIT: "7",
      });
      await waitFor("the command to start", () => started(b, "j"));
      x.child.kill(`SIG${sig}`);
      await waitFor(`the command to get SIG${sig}`, () => log(b).includes(`got ${sig} j`));
      await waitFor("the wrapper to wait for the command", () =>
        x.err().includes("heavy-lock: the job has exited"),
      );
      expect(x.code()).toBeUndefined();
      expect(claims(b, "exclusive")).toEqual([String(x.child.pid)]);
      release(b, "j");
      // the job (the prefix) died of the signal: that is the status that comes back
      expect(await exited(x)).toEqual({ code: 128 + SIGNALS[sig], signal: null });
      expect(log(b)).toContain("end j");
      expect(claims(b, "exclusive")).toEqual([]);
    },
  );

  it("a process that outlives its job after a signal is waited for at most HEAVY_LOCK_SIGNAL_WAIT_S, and named with its command", async () => {
    const b = setup();
    const x = run(b, ["fnm", "exec", "--using=24", "--", "npm", "run", "build"], {
      FAKE_NAME: "j",
      FAKE_HOLD: "1",
      HEAVY_LOCK_SIGNAL_WAIT_S: "0.5", // MAX_WAIT_S stays 15: this bound is the one that ends it
    });
    await waitFor("the command to start", () => started(b, "j"));
    x.child.kill("SIGTERM");
    // the command still holds the wrapper's stderr open, so the process exit is what ends this
    expect(await exited(x, 8_000, "gone")).toEqual({ code: 143, signal: null });
    await waitFor("the wrapper's last line", () => x.err().includes("heavy-lock: gave up"));
    expect(x.err()).toMatch(
      /heavy-lock: the job has exited; its processes are still running, so the claim stays \(at most 0\.5s\): \d+ \S*sh \S*\/npm run build/,
    );
    expect(x.err()).toMatch(
      /heavy-lock: gave up after \d+s waiting for the job's processes to exit; the claim is released, and these still run: \d+ \S*sh \S*\/npm run build/,
    );
    expect(log(b)).toContain("got TERM j");
    expect(log(b)).not.toContain("end j"); // it ignores TERM and still holds; cleanup kills it
    expect(claims(b, "exclusive")).toEqual([]);
  });

  it("a signal while waiting for a turn ends the wait: no job, no claim left", async () => {
    const b = setup();
    const x1 = run(b, ["npm", "ci"], { FAKE_NAME: "x1", FAKE_HOLD: "1" });
    await waitFor("x1 to start", () => started(b, "x1"));
    const x2 = run(b, ["npm", "run", "build"], { FAKE_NAME: "x2" });
    await waitFor("x2 to wait", waiting(x2));
    x2.child.kill("SIGTERM");
    expect(await exited(x2)).toEqual({ code: 143, signal: null });
    expect(started(b, "x2")).toBe(false);
    expect(claims(b, "exclusive")).toEqual([String(x1.child.pid)]);
    release(b, "x1");
    expect((await exited(x1)).code).toBe(0);
  });

  it("an interrupted run leaves nothing behind: once the test process is gone, a holding stand-in that ignores the signal ends, and so does the wrapper waiting on it", async () => {
    const b = setup();
    // stands in for the test process (the vitest worker) that a Ctrl-C of the suite would end
    const owner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    try {
      const x = run(b, ["fnm", "exec", "--using=24", "--", "npm", "run", "build"], {
        FAKE_NAME: "j",
        FAKE_HOLD: "1",
        FAKE_OWNER: String(owner.pid),
        HEAVY_LOCK_SIGNAL_WAIT_S: "30", // well past this case's waits: not what ends it
      });
      await waitFor("the command to start", () => started(b, "j"));
      x.child.kill("SIGINT");
      await waitFor("the wrapper to wait for the command", () =>
        x.err().includes("heavy-lock: the job has exited"),
      );
      // it ignores INT and holds on; its handler runs once its current sleep returns, which can be
      // after the wrapper has seen the prefix die (QA-2-077), so this waits rather than reads once
      await waitFor("the command to get SIGINT", () => log(b).includes("got INT j"));
      owner.kill("SIGKILL");
      expect(await exited(x, 8_000)).toEqual({ code: 130, signal: null });
      expect(x.err()).not.toContain("gave up");
      expect(log(b)).not.toContain("end j");
      expect(claims(b, "exclusive")).toEqual([]);
      await waitFor("the run's process group to be empty", () => {
        try {
          process.kill(-x.child.pid!, 0);
          return false;
        } catch {
          return true;
        }
      });
    } finally {
      owner.kill("SIGKILL");
    }
  });

  it.each([
    ["an exclusive job", ["npm", "run", "build"], ["npm", "test"], "inner exclusive", 0],
    ["an exclusive job", ["npm", "run", "build"], ["npm", "ci"], "inner exclusive", 0],
    ["a shared job", ["npm", "test"], ["npm", "run", "lint"], "inner shared", 0],
  ] as [string, string[], string[], string, number][])(
    "a nested call inside %s runs at once under the outer claim: %j calls %j",
    async (_what, outer, inner, line, status) => {
      const b = setup();
      const then = `FAKE_NAME=inner "${SCRIPT}" ${inner.join(" ")}`;
      const o = run(b, outer, { FAKE_NAME: "outer", FAKE_THEN: then, MAX_WAIT_S: "3" });
      expect((await exited(o)).code).toBe(0);
      expect(log(b)).toContain(`start ${line}`);
      expect(log(b)).toContain(`inner outer ${String(status)}`);
      expect(o.err()).not.toContain("waiting");
    },
  );

  it.each([
    // runs at once, as the outer job's own
    ["an exclusive job", ["npm", "run", "build"], "exclusive", ["npm", "run", "lint"], 0],
    // refused at once, as with the wrapper alive: never a wait for its own parent's claim
    ["a shared job", ["npm", "test"], "shared", ["npm", "run", "build"], 75],
  ] as [string, string[], "shared" | "exclusive", string[], number][])(
    "a nested call from %s whose wrapper alone was killed (SIGKILL) is decided at once under the claim the job still holds",
    async (_what, outer, kind, inner, status) => {
      const b = setup();
      const then = `FAKE_NAME=inner "${SCRIPT}" ${inner.join(" ")}`;
      const o = run(b, outer, {
        FAKE_NAME: "outer",
        FAKE_HOLD: "1",
        FAKE_THEN: then,
        MAX_WAIT_S: "3",
      });
      await waitFor("the outer job to start", () => started(b, "outer"));
      await waitFor("the claim to name the job", () =>
        /^job \d+ /m.test(claimText(b, kind, o.child.pid)),
      );
      process.kill(o.child.pid!, "SIGKILL"); // the wrapper only; its job runs on
      expect((await exited(o, 8_000, "gone")).signal).toBe("SIGKILL");
      release(b, "outer");
      await waitFor("the outer job to end", () => log(b).includes("end outer"));
      expect(log(b)).toContain(`inner outer ${String(status)}`);
      if (status === 0) expect(log(b)).toContain(`start inner ${kind}`);
      else expect(o.err()).toMatch(/heavy-lock: refusing .*exclusive.* inside a shared/);
      expect(o.err()).not.toContain("waiting");
    },
  );

  it("an exclusive call inside a shared job is refused at once (exit 75), never a deadlock", async () => {
    const b = setup();
    const then = `FAKE_NAME=inner "${SCRIPT}" npm run build`;
    const o = run(b, ["npm", "test"], { FAKE_NAME: "outer", FAKE_THEN: then, MAX_WAIT_S: "5" });
    expect((await exited(o, 4_000)).code).toBe(0);
    expect(log(b)).toContain("inner outer 75");
    expect(log(b)).not.toContain("start inner exclusive");
    expect(o.err()).toMatch(/heavy-lock: refusing .*exclusive.* inside a shared/);
  });
});

describe.skipIf(!HAS_ZSH)("scripts/dev/heavy-lock.sh: the free-memory gate", () => {
  const mem = (b: Box, value: string) => {
    writeFileSync(path.join(b.dir, "free-pct"), value);
  };
  const gate = (b: Box, extra: Env = {}) => ({
    HEAVY_LOCK_TEST_FREE_PCT_FILE: path.join(b.dir, "free-pct"),
    HEAVY_LOCK_MIN_FREE_PCT: "10",
    ...extra,
  });

  it("waits while free memory is low, holding no claim, and starts once it rises", async () => {
    const b = setup();
    mem(b, "5");
    const s = run(b, ["npm", "test"], { FAKE_NAME: "m", ...gate(b) });
    await waitFor("the memory wait", () => s.err().includes("free memory 5%"));
    expect(s.err().match(/heavy-lock: /g)).toHaveLength(1); // one line when the wait starts
    expect(s.err()).toContain("(0s so far, at most 1800s)");
    expect(started(b, "m")).toBe(false);
    expect([...claims(b, "shared"), ...claims(b, "exclusive")]).toEqual([]);
    const x = run(b, ["npm", "ci"], { FAKE_NAME: "x" }); // not held back by the waiting job
    expect((await exited(x)).code).toBe(0);
    expect(started(b, "m")).toBe(false);
    mem(b, "50");
    expect((await exited(s)).code).toBe(0);
    expect(log(b)).toEqual(["start x exclusive", "end x", "start m shared", "end m"]);
  });

  it("by default waits below 10 % free memory, and not at 10 %", async () => {
    const b = setup();
    const unset = { HEAVY_LOCK_MIN_FREE_PCT: undefined }; // the default threshold
    mem(b, "10");
    const s1 = run(b, ["npm", "test"], { FAKE_NAME: "m1", ...gate(b), ...unset });
    expect((await exited(s1)).code).toBe(0);
    expect(s1.err()).toBe("");
    mem(b, "9");
    const s2 = run(b, ["npm", "test"], { FAKE_NAME: "m2", ...gate(b), ...unset });
    await waitFor("the memory wait", () => s2.err().includes("free memory 9% < 10%"));
    expect(started(b, "m2")).toBe(false);
    mem(b, "10");
    expect((await exited(s2)).code).toBe(0);
  });

  it("starts anyway, with a warning, after HEAVY_LOCK_MEM_WAIT_S", async () => {
    const b = setup();
    mem(b, "3");
    const t0 = Date.now();
    const s = run(b, ["npm", "test"], {
      FAKE_NAME: "m",
      ...gate(b, { HEAVY_LOCK_MEM_WAIT_S: "0.4" }),
    });
    expect((await exited(s)).code).toBe(0);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(400);
    expect(s.err()).toMatch(/free memory still 3% .*starting anyway/);
    expect(started(b, "m")).toBe(true);
  });

  it.each(["", "abc", "101", "-1", "5.5", " 5", "1e1"])(
    "is skipped silently when the reading is not an integer 0-100 (%j)",
    async (value) => {
      const b = setup();
      mem(b, value);
      const s = run(b, ["npm", "test"], { FAKE_NAME: "m", ...gate(b) });
      expect((await exited(s)).code).toBe(0);
      expect(s.err()).toBe("");
    },
  );

  it("reads the machine's own figure where there is one (macOS), and is silent where there is none", async () => {
    const b = setup();
    const own = spawnSync("sysctl", ["-n", "kern.memorystatus_level"], { encoding: "utf8" });
    const s = run(b, ["npm", "test"], {
      FAKE_NAME: "m",
      HEAVY_LOCK_MIN_FREE_PCT: "101", // above any reading, so a reading always makes it wait
      HEAVY_LOCK_MEM_WAIT_S: "0.2",
    });
    expect((await exited(s)).code).toBe(0);
    if (own.status === 0 && /^\d+$/.test(own.stdout.trim())) {
      expect(s.err()).toMatch(/starting anyway/);
    } else {
      expect(s.err()).toBe("");
    }
  });
});

describe.skipIf(!HAS_ZSH)(
  "scripts/dev/with-node.sh: nothing stands between the caller and the command",
  () => {
    const nvmrc = readFileSync(path.join(ROOT, ".nvmrc"), "utf8").trim();

    it("hands its place to the command (exec), with the PATH fnm gives this repo's Node version", () => {
      const b = setup();
      const r = spawnSync(WITH_NODE_SCRIPT, ["sh", "-c", 'echo "$$ $PATH"; exit 5'], {
        env: b.env(),
        encoding: "utf8",
      });
      expect(r.status).toBe(5);
      const [pid = "", p = ""] = r.stdout.trim().split(" ");
      // the same process: a signal sent to it reaches the command, not a parent that drops it
      expect(Number(pid)).toBe(r.pid);
      expect(p.split(path.delimiter)[0]).toBe(path.join(b.fake, "node-bin"));
      expect(readFileSync(path.join(b.fake, "fnm.log"), "utf8")).toBe(
        `exec --using=${nvmrc} -- printenv PATH\n`,
      );
    });

    it("runs nothing when fnm fails", () => {
      const b = setup();
      const r = spawnSync(WITH_NODE_SCRIPT, ["argdump", "x"], {
        env: b.env({ FAKE_FNM_FAIL: "1" }),
        encoding: "utf8",
      });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("fnm: cannot use that version");
      expect(existsSync(path.join(b.fake, "argdump.args"))).toBe(false);
    });
  },
);
