import { expect, test } from "bun:test";

const waitModule = new URL("../src/runtime/process-wait.ts", import.meta.url).href;

async function isolated(source: string): Promise<void> {
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `import assert from "node:assert/strict";
${source}`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const deadline = setTimeout(() => child.kill("SIGKILL"), 4_000);
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "", stderr: "" });
  } finally {
    clearTimeout(deadline);
  }
}

const stub = `
class ControlledWorker {
  static instances = [];
  static constructorError;
  ready = false;
  terminated = false;
  sent = [];
  requests = new Map();
  acknowledged = [];
  postError;
  constructor() {
    if (ControlledWorker.constructorError) throw ControlledWorker.constructorError;
    ControlledWorker.instances.push(this);
  }
  postMessage(message) {
    assert.equal(this.ready, true, "PID posted before readiness");
    if (this.postError) throw this.postError;
    if (message.kind === "ack") { this.acknowledged.push(message.id); return; }
    this.requests.set(message.pid, message);
    this.sent.push(message.pid);
  }
  announceReady() {
    this.ready = true;
    this.onmessage({ data: { ready: true } });
  }
  result(pid, result, status, id = this.requests.get(pid)?.id) { this.onmessage({ data: { id, pid, result, status } }); }
  fail(error) { this.onerror({ error, message: error.message }); }
  terminate() { this.terminated = true; }
}
globalThis.Worker = ControlledWorker;
const { waitForChildProcess } = await import(${JSON.stringify(waitModule)});
const fallback = () => { throw new Error("unexpected fallback"); };
const wait = (pid, observed = () => null) => waitForChildProcess(pid, fallback, observed);
`;

const linuxTest = process.platform === "linux" ? test : test.skip;

const nativeSpawn = `
import { dlopen, FFIType, ptr } from "bun:ffi";
const libc = dlopen("libc.so.6", {
  posix_spawn: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
});
function spawn(script) {
  const storage = ["/bin/sh", "-c", script].map(value => Buffer.from(value + "\\0"));
  const argv = new BigUint64Array(4);
  storage.forEach((value, index) => { argv[index] = BigInt(ptr(value)); });
  const env = new BigUint64Array(1);
  const pid = new Int32Array(1);
  assert.equal(libc.symbols.posix_spawn(ptr(pid), ptr(storage[0]), null, null, ptr(argv), ptr(env)), 0);
  return pid[0];
}
`;

linuxTest("process waiter queues the first and concurrent PIDs until explicit readiness", async () => {
  await isolated(`${stub}
const first = wait(101);
const second = wait(102);
const worker = ControlledWorker.instances[0];
let settled = false;
first.then(() => { settled = true; });
await Promise.resolve();
assert.equal(settled, false);
assert.deepEqual(worker.sent, []);
assert.equal(ControlledWorker.instances.length, 1);
worker.announceReady();
assert.deepEqual(worker.sent, [101, 102]);
worker.announceReady();
assert.deepEqual(worker.sent, [101, 102]);
worker.result(102, 102, 23 << 8);
assert.equal(worker.terminated, false);
worker.result(101, 101, 9);
assert.deepEqual(await Promise.all([first, second]), [137, 23]);
assert.equal(worker.terminated, true);
const third = wait(103);
assert.equal(ControlledWorker.instances.length, 2);
const successor = ControlledWorker.instances[1];
successor.announceReady();
assert.deepEqual(successor.sent, [103]);
successor.result(103, 103, 0);
assert.equal(await third, 0);
assert.equal(successor.terminated, true);
`);
});

linuxTest("process waiter rejects queued and posted waits on failure and ignores retired generations", async () => {
  await isolated(`${stub}
const first = wait(201);
const second = wait(202);
const queued = Promise.allSettled([first, second]);
const oldWorker = ControlledWorker.instances[0];
const startupError = new Error("worker startup failed");
oldWorker.fail(startupError);
assert.deepEqual(await queued, [
  { status: "rejected", reason: startupError },
  { status: "rejected", reason: startupError },
]);
assert.equal(oldWorker.terminated, true);
const replacement = wait(201);
const posted = wait(203);
const results = Promise.allSettled([replacement, posted]);
const newWorker = ControlledWorker.instances[1];
oldWorker.announceReady();
oldWorker.result(201, 201, 0);
oldWorker.fail(new Error("late old error"));
assert.deepEqual(newWorker.sent, []);
assert.equal(newWorker.terminated, false);
newWorker.announceReady();
assert.deepEqual(newWorker.sent, [201, 203]);
const runtimeError = new Error("worker failed after ready");
newWorker.fail(runtimeError);
assert.deepEqual(await results, [
  { status: "rejected", reason: runtimeError },
  { status: "rejected", reason: runtimeError },
]);
const recovered = wait(204);
const recoveredWorker = ControlledWorker.instances[2];
recoveredWorker.announceReady();
recoveredWorker.result(204, 204, 12 << 8);
assert.equal(await recovered, 12);
`);
});

linuxTest("process waiter recovers from construction, post and message failures without stranded waits", async () => {
  await isolated(`${stub}
const constructorError = new Error("constructor failed");
ControlledWorker.constructorError = constructorError;
await assert.rejects(wait(301), error => error === constructorError);
ControlledWorker.constructorError = undefined;
const first = wait(301);
const second = wait(302);
const queued = Promise.allSettled([first, second]);
const worker = ControlledWorker.instances[0];
const postError = new Error("post failed");
worker.postError = postError;
worker.announceReady();
assert.deepEqual(await queued, [
  { status: "rejected", reason: postError },
  { status: "rejected", reason: postError },
]);
assert.equal(worker.terminated, true);
const messageWait = wait(303);
const rejectedMessage = assert.rejects(messageWait, /could not be deserialized/);
ControlledWorker.instances[1].onmessageerror();
await rejectedMessage;
const final = wait(301);
const finalWorker = ControlledWorker.instances[2];
finalWorker.announceReady();
finalWorker.result(301, 301, 7 << 8);
assert.equal(await final, 7);
`);
});

linuxTest("process waiter preserves duplicate protection and fail-closed unobserved ECHILD results", async () => {
  await isolated(`${stub}
const first = wait(401);
await assert.rejects(wait(401), /already being waited/);
const worker = ControlledWorker.instances[0];
worker.announceReady();
assert.deepEqual(worker.sent, [401]);
worker.result(401, -1, 0);
assert.equal(await first, -1);
const observed = wait(402, () => 19);
const observedWorker = ControlledWorker.instances[1];
observedWorker.announceReady();
observedWorker.result(402, -1, 0);
assert.equal(await observed, 19);
const stopped = wait(403);
const stoppedWorker = ControlledWorker.instances[2];
stoppedWorker.announceReady();
stoppedWorker.result(403, 403, 0x7f);
assert.equal(await stopped, -1);
`);
});

linuxTest("process waiter retransmits dropped requests and cannot settle a reused PID from stale replies", async () => {
  await isolated(`${stub}
const first = wait(501);
const overlapping = wait(502);
const worker = ControlledWorker.instances[0];
worker.announceReady();
const firstId = worker.requests.get(501).id;
const post = worker.postMessage.bind(worker);
worker.postMessage = message => {
  post(message);
  if (message.kind === "wait" && message.pid === 501) worker.result(501, 501, 17 << 8);
};
assert.equal(await first, 17);
assert.equal(worker.sent.length >= 2, true);
assert.equal(worker.acknowledged.includes(firstId), true);
worker.postMessage = post;
const second = wait(501);
const secondId = worker.requests.get(501).id;
assert.notEqual(secondId, firstId);
let settled = false;
second.then(() => { settled = true; });
worker.result(501, 501, 17 << 8, firstId);
await Promise.resolve();
assert.equal(settled, false);
worker.result(501, 501, 23 << 8, secondId);
assert.equal(await second, 23);
worker.result(502, 502, 0);
assert.equal(await overlapping, 0);
`);
});

linuxTest(
  "wait worker replays readiness and terminal results until acknowledgement without reaping twice",
  async () => {
    await isolated(`
${nativeSpawn}
const posted = [];
globalThis.self = { postMessage: message => posted.push(message) };
let tick;
globalThis.setInterval = callback => { tick = callback; return 0; };
await import(${JSON.stringify(new URL("../src/runtime/process-wait-worker.ts", import.meta.url).href)});
assert.deepEqual(posted.pop(), { ready: true });
tick();
assert.deepEqual(posted.pop(), { ready: true });
const pid = spawn("exit 37");
self.onmessage({ data: { kind: "wait", id: 1, pid } });
for (let attempt = 0; attempt < 100 && posted.length === 0; attempt += 1) {
  tick();
  if (posted.length === 0) await Bun.sleep(10);
}
const result = posted.pop();
assert.deepEqual(result, { id: 1, pid, result: pid, status: 37 << 8 });
tick();
assert.deepEqual(posted.pop(), result);
self.onmessage({ data: { kind: "wait", id: 1, pid } });
tick();
assert.deepEqual(posted.pop(), result);
self.onmessage({ data: { kind: "ack", id: 1 } });
tick();
assert.equal(posted.length, 0);
self.onmessage({ data: { kind: "wait", id: 2, pid } });
tick();
assert.deepEqual(posted.pop(), { id: 2, pid, result: -1, status: 0 });
libc.close();
`);
  },
);

linuxTest("process waiter reaps short-lived native children in a fresh Bun process", async () => {
  await isolated(`
${nativeSpawn}
const { waitForChildProcess } = await import(${JSON.stringify(waitModule)});
const fallback = () => { throw new Error("unexpected fallback"); };
for (const [script, expected] of [["exit 37", 37], ["kill -TERM $$", 143], ["exit 0", 0]]) {
  const pid = spawn(script);
  assert.equal(await waitForChildProcess(pid, fallback, () => null), expected);
  assert.equal(await waitForChildProcess(pid, fallback, () => null), -1);
  await new Promise(resolve => setTimeout(resolve, 10));
}
const concurrent = [spawn("sleep 0.02; exit 11"), spawn("exit 12")];
assert.deepEqual(await Promise.all(concurrent.map(pid => waitForChildProcess(pid, fallback, () => null))), [11, 12]);
libc.close();
`);
});
