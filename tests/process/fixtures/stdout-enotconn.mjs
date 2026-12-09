// stdout-enotconn.mjs — a preload (`node --import`) for tests/process/cli.test.ts (QA-2-068): the
// first write to stdout goes through and every later one fails with ENOTCONN, as a write does on
// macOS now and then when stdout is a Unix-domain socket (what a Node parent's `stdio: "pipe"` gives
// a child) and the reader closes while the write is in progress. That kernel race cannot be forced
// from outside the process; this makes the same 'error' reach the real `ff` on every run and on every
// platform. A failure is reported as Node's socket write reports one: `destroy(errnoException, cb)`.
import { constants } from "node:os";

const out = process.stdout;
const realWrite = out._write;
let writes = 0;

function fail(cb) {
  const e = Object.assign(new Error("write ENOTCONN"), {
    errno: -constants.errno.ENOTCONN,
    code: "ENOTCONN",
    syscall: "write",
  });
  out.destroy(e, cb);
}

out._write = function (chunk, encoding, cb) {
  writes += 1;
  if (writes === 1) {
    realWrite.call(this, chunk, encoding, cb);
    return;
  }
  fail(cb);
};
out._writev = function (_chunks, cb) {
  writes += 1;
  fail(cb);
};
