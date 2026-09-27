import { expect, test } from "bun:test";
import { PackObjectsQueue } from "../src/review/pack-objects-queue.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

test("an aborted waiter releases its place only after the active pack finishes", async () => {
  const queue = new PackObjectsQueue();
  const started = deferred<void>();
  const firstPack = deferred<number>();
  const first = queue.run({}, async () => {
    started.resolve();
    return firstPack.promise;
  });
  await started.promise;

  const controller = new AbortController();
  let abortedWorkStarted = false;
  const aborted = queue.run({ signal: controller.signal }, async () => {
    abortedWorkStarted = true;
    return 2;
  });
  let successorStarted = false;
  const successor = queue.run({}, async () => {
    successorStarted = true;
    return 3;
  });
  controller.abort();
  await expect(aborted).rejects.toThrow("Frozen corpus preparation aborted");
  expect(abortedWorkStarted).toBe(false);
  expect(successorStarted).toBe(false);

  firstPack.resolve(1);
  expect(await first).toBe(1);
  expect(await successor).toBe(3);
  expect(successorStarted).toBe(true);
});

test("a waiting deadline expires without running pack work or blocking its successor", async () => {
  const queue = new PackObjectsQueue();
  const started = deferred<void>();
  const firstPack = deferred<void>();
  const first = queue.run({}, async () => {
    started.resolve();
    await firstPack.promise;
  });
  await started.promise;

  let expiredWorkStarted = false;
  const expired = queue.run({ deadlineMs: Date.now() + 25 }, async () => {
    expiredWorkStarted = true;
  });
  let successorStarted = false;
  const successor = queue.run({}, async () => {
    successorStarted = true;
  });
  await expect(expired).rejects.toThrow("Frozen corpus preparation deadline expired");
  expect(expiredWorkStarted).toBe(false);
  expect(successorStarted).toBe(false);

  firstPack.resolve();
  await first;
  await successor;
  expect(successorStarted).toBe(true);
});

test("failed pack work releases the slot for a later export", async () => {
  const queue = new PackObjectsQueue();
  const started = deferred<void>();
  const firstPack = deferred<void>();
  const first = queue.run({}, async () => {
    started.resolve();
    await firstPack.promise;
    throw new Error("pack failed");
  });
  await started.promise;
  let successorStarted = false;
  const successor = queue.run({}, async () => {
    successorStarted = true;
    return "complete";
  });
  expect(successorStarted).toBe(false);
  firstPack.resolve();
  await expect(first).rejects.toThrow("pack failed");
  expect(await successor).toBe("complete");
  expect(successorStarted).toBe(true);
});
