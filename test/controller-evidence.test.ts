import { expect, test } from "bun:test";
import { ControllerEvidenceSlots } from "../src/runtime/controller-evidence.js";

const signal = new AbortController().signal;

test("a busy repository yields the next evidence slot to a waiting one", async () => {
  const slots = new ControllerEvidenceSlots(2);
  const order: string[] = [];
  const take = async (repository: string, name: string) => {
    const release = await slots.acquire(repository, signal);
    order.push(name);
    return release;
  };
  const first = await take("busy", "busy-1");
  const second = await take("busy", "busy-2");
  const third = take("busy", "busy-3");
  const other = take("quiet", "quiet-1");
  await Bun.sleep(0);
  expect(order).toEqual(["busy-1", "busy-2"]);
  first();
  first();
  const quiet = await other;
  expect(order).toEqual(["busy-1", "busy-2", "quiet-1"]);
  second();
  (await third)();
  quiet();
  expect(order).toEqual(["busy-1", "busy-2", "quiet-1", "busy-3"]);
});

test("an aborted waiter leaves the queue without taking a slot", async () => {
  const slots = new ControllerEvidenceSlots(1);
  const release = await slots.acquire("a", signal);
  const aborter = new AbortController();
  const waiting = slots.acquire("b", aborter.signal);
  aborter.abort(new Error("review ended"));
  await expect(waiting).rejects.toThrow("review ended");
  release();
  (await slots.acquire("c", signal))();
  await expect(slots.acquire("d", AbortSignal.abort(new Error("already ended")))).rejects.toThrow("already ended");
});
