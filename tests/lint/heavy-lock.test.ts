// heavy-lock.test.ts — scripts/dev/heavy-lock.sh, the wrapper heavy jobs run through
// (CONTRIBUTING.md § Workflow). Jobs in one checkout share node_modules/, dist/ and coverage/:
// a job that rewrites them runs alone (exclusive), jobs that only read run together (shared), and
// nothing waits for another checkout or worktree; a free-memory check is the one machine-wide part.
// Every case runs the real script with HEAVY_LOCK_DIR in a temp dir and stand-in commands first on
// PATH (npm, npx, tsc, vitest… are a POSIX sh script that records how it ran, then holds until the
// test writes its release file), so no real install or build ever runs. Synchronisation is on files
// the stand-ins and the wrapper write (started markers, the wrapper's own "waiting" line), never on
// fixed sleeps; every process a case starts is killed with its process group afterwards.
// The claim files are part of the contract read here: <lock>/shared/<pid> and
// <lock>/exclusive/<pid>, one per running wrapper.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ROOT, tempDir } from "./helpers.js";

const SCRIPT = path.join(ROOT, "scripts", "dev", "heavy-lock.sh");
const HAS_ZSH = existsSync("/bin/zsh") || spawnSync("zsh", ["-c", "true"]).status === 0;
const SIGNALS = { INT: 2, TERM: 15, HUP: 1 } as const;
type Sig = keyof typeof SIGNALS;

/**
 * The stand-in for every command the wrapper may run. It logs `start <name> <HEAVY_LOCK_MODE>`,
 * writes its argv NUL-separated to <name>.args and stdin to <name>.stdin (FAKE_STDIN=1), touches
 * <name>.started, logs any INT/TERM/HUP it gets (FAKE_ON_SIGNAL=die: then dies of it), holds until
 * <name>.release exists (FAKE_HOLD=1), runs FAKE_THEN in sh (a nested call) and logs its status,
 * logs `end <name>` and exits FAKE_EXIT.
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
  while [ ! -e "$d/$n.release" ]; do sleep 0.05; done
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
/** The documented wrapper prefixes: with-node.sh and `fnm exec … --` just run their command. */
const WITH_NODE = `#!/bin/sh\nexec "$@"\n`;
const FNM = `#!/bin/sh
shift
while [ $# -gt 0 ]; do case $1 in --) shift; break;; -*) shift;; *) break;; esac; done
exec "$@"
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

/** Every package.json script, classified after reading its body (the wrapper must agree). */
const SCRIPT_MODES: Record<string, "shared" | "exclusive"> = {
  build: "exclusive", // tsc -p tsconfig.build.json: rewrites dist/
  typecheck: "shared", // tsc --noEmit
  lint: "shared", // eslint, no --fix
  format: "exclusive", // prettier --write: rewrites the sources other jobs read
  "format:check": "shared",
  test: "shared", // vitest run --project unit, no coverage
  "test:coverage": "exclusive", // writes coverage/
  "test:process": "shared", // spawns node dist/cli.js: reads dist/
  "test:all": "shared", // vitest run, no coverage
  "check:no-scripts": "shared",
  "check:licenses": "shared",
  "check:runtime-tree": "shared",
  "check:coverage": "shared", // reads coverage/
  "pack:scan": "shared", // npm pack --dry-run --ignore-scripts: reads dist/
  smoke: "shared", // spawns node dist/cli.js
  "build:skills": "exclusive", // rewrites skills/
  "check:skills": "shared", // build-skills --check writes nothing
};

interface Box {
  dir: string;
  lock: string;
  fake: string;
  env: (extra?: Record<string, string>) => NodeJS.ProcessEnv;
}
interface Run {
  child: ChildProcess;
  err: () => string;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  code: () => number | null | undefined;
}

let box: (Box & { cleanup: () => void; runs: Run[] }) | undefined;
afterEach(() => {
  if (box === undefined) return;
  for (const r of box.runs) {
    if (r.code() !== undefined) continue;
    try {
      process.kill(-r.child.pid!, "SIGKILL"); // the wrapper leads its group; its job is in it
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
    if (!/^(HEAVY_LOCK_|FAKE_|MAX_WAIT_S$)/.test(k)) base[k] = v;
  }
  const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
    ...base,
    HOME: t.dir,
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    HEAVY_LOCK_DIR: lock,
    HEAVY_LOCK_POLL_S: "0.05",
    HEAVY_LOCK_MEM_POLL_S: "0.05",
    HEAVY_LOCK_MIN_FREE_PCT: "0", // the gate never waits unless a case turns it on
    MAX_WAIT_S: "15", // a broken case ends instead of hanging
    FAKE_DIR: fake,
    ...extra,
  });
  box = { dir: t.dir, lock, fake, env, cleanup: t.cleanup, runs: [] };
  return box;
}

/** Starts the wrapper (its own process group, so cleanup can kill the job with it). */
function run(b: Box & { runs: Run[] }, args: string[], extra: Record<string, string> = {}): Run {
  const child = spawn(SCRIPT, args, {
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
  child.stdin.end();
  const r: Run = { child, err: () => err, exit, code: () => code };
  b.runs.push(r);
  return r;
}

/** Classifies without running anything: `<mode>\t<reason>\t<lock dir>`. */
function dryRun(b: Box, args: string[], extra: Record<string, string> = {}) {
  const r = spawnSync(SCRIPT, args, {
    cwd: b.dir,
    env: b.env({ HEAVY_LOCK_DRY_RUN: "1", ...extra }),
    encoding: "utf8",
    timeout: 10_000,
  });
  const [mode = "", reason = "", lock = ""] = r.stdout.trim().split("\t");
  return { status: r.status, mode, reason, lock, stderr: r.stderr };
}

async function waitFor(what: string, ok: () => boolean, ms = 8_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}
async function exited(r: Run, ms = 8_000) {
  let out: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  void r.exit.then((v) => (out = v));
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
const waiting = (r: Run) => () => r.err().includes("heavy-lock: waiting");
/** A pid that is certainly dead: a process that has already exited. */
const deadPid = () => Number(spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout);

it("zsh is installed where CI runs this suite (the wrapper is a zsh script)", () => {
  if (process.env.CI === "true") expect(HAS_ZSH).toBe(true);
});

describe.skipIf(!HAS_ZSH)("scripts/dev/heavy-lock.sh: which jobs take turns", () => {
  it("classifies every package.json script explicitly (a new script fails here until it is)", () => {
    const b = setup();
    const scripts = (
      JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
        scripts: Record<string, string>;
      }
    ).scripts;
    expect(Object.keys(SCRIPT_MODES).sort()).toEqual(Object.keys(scripts).sort());
    for (const [name, mode] of Object.entries(SCRIPT_MODES)) {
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
    // tools called directly or through npx
    [["tsc", "--noEmit", "-p", "tsconfig.json"], "shared"],
    [["npx", "tsc", "--noEmit"], "shared"],
    [["tsc", "-p", "tsconfig.build.json"], "exclusive"],
    [["tsc", "--noEmit", "--incremental"], "exclusive"],
    [["tsc", "-b"], "exclusive"],
    [["vitest", "run", "tests/lint"], "shared"],
    [["npx", "vitest", "run"], "shared"],
    [["npx", "--yes", "vitest", "run"], "shared"],
    [["vitest"], "exclusive"],
    [["npx", "eslint", "."], "shared"],
    [["npx", "eslint", "--fix", "."], "exclusive"],
    [["npx", "prettier", "--check", "."], "shared"],
    [["npx", "prettier", "--write", "."], "exclusive"],
    [["npx", "prettier", "."], "exclusive"],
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

  it("HEAVY_LOCK_EXCLUSIVE=1 makes any job exclusive", () => {
    const b = setup();
    expect(dryRun(b, ["npm", "test"]).mode).toBe("shared");
    expect(dryRun(b, ["npm", "test"], { HEAVY_LOCK_EXCLUSIVE: "1" }).mode).toBe("exclusive");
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
    expect(s.err() + x.err()).toContain(`pid ${String(d1)} is not running it`);
    expect(s.err() + x.err()).toContain(`pid ${String(d2)} is not running it`);
  });

  it("a claim whose pid now belongs to another program (after a reboot) is removed too", async () => {
    const b = setup();
    mkdirSync(path.join(b.lock, "exclusive"), { recursive: true });
    writeFileSync(path.join(b.lock, "exclusive", String(process.pid)), "npm ci\n");
    const s = run(b, ["npm", "test"], { FAKE_NAME: "s", MAX_WAIT_S: "3" });
    expect((await exited(s)).code).toBe(0);
    expect(s.err()).toContain(`pid ${String(process.pid)} is not running it`);
    expect(claims(b, "exclusive")).toEqual([]);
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
  const gate = (b: Box, extra: Record<string, string> = {}) => ({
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
    expect(started(b, "m")).toBe(false);
    expect([...claims(b, "shared"), ...claims(b, "exclusive")]).toEqual([]);
    const x = run(b, ["npm", "ci"], { FAKE_NAME: "x" }); // not held back by the waiting job
    expect((await exited(x)).code).toBe(0);
    expect(started(b, "m")).toBe(false);
    mem(b, "50");
    expect((await exited(s)).code).toBe(0);
    expect(log(b)).toEqual(["start x exclusive", "end x", "start m shared", "end m"]);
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
