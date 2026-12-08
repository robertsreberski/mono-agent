// Imported lexically into the Agent module by the physical proof's loader.
// This cannot replace the clocks used by Exec or process-group cleanup.
import assert from "node:assert/strict";

const pending = new Map();
let sequence = 0;

export const ownerTimers = {
  setTimeout(callback, delay) {
    const id = ++sequence;
    pending.set(id, { callback, delay });
    return id;
  },
  clearTimeout(id) {
    pending.delete(id);
  },
  fire(expectedDelay) {
    assert.equal(pending.size, 1, "Expected one Agent owner timer at this boundary.");
    const [id, timer] = pending.entries().next().value;
    assert.equal(timer.delay, expectedDelay);
    pending.delete(id);
    timer.callback();
  },
};
