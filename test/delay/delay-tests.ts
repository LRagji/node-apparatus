import assert from "node:assert";
import { describe, it } from "node:test";
import { createSandbox } from "sinon";
import { boundedRandomDelay, delay } from "../../src/index.js";

describe("delay", () => {
    it("resolves only after the requested time", async () => {
        const sandbox = createSandbox();
        const clock = sandbox.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            let finished = false;
            const pending = delay(100).then(() => { finished = true; });
            await clock.tickAsync(99);
            assert.strictEqual(finished, false);
            await clock.tickAsync(1);
            await pending;
            assert.strictEqual(finished, true);
        } finally {
            sandbox.restore();
        }
    });

    it("rejects invalid durations", async () => {
        for (const value of [-1, 0.5, NaN, Infinity, 2_147_483_648]) {
            await assert.rejects(delay(value), RangeError);
        }
    });

    it("rejects an already-aborted signal without scheduling a timer", async () => {
        const sandbox = createSandbox();
        const clock = sandbox.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            const controller = new AbortController();
            controller.abort();
            await assert.rejects(delay(100, controller.signal), { name: "AbortError" });
            assert.strictEqual(clock.countTimers(), 0);
        } finally {
            sandbox.restore();
        }
    });

    it("cancels a pending timer when aborted", async () => {
        const sandbox = createSandbox();
        const clock = sandbox.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            const controller = new AbortController();
            const pending = delay(100, controller.signal);
            const rejected = assert.rejects(pending, { name: "AbortError" });
            assert.strictEqual(clock.countTimers(), 1);
            controller.abort();
            await rejected;
            assert.strictEqual(clock.countTimers(), 0);
        } finally {
            sandbox.restore();
        }
    });
});

describe("boundedRandomDelay", () => {
    it("waits for the selected duration including both bounds", async () => {
        const sandbox = createSandbox();
        const clock = sandbox.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const random = sandbox.stub(Math, "random");
        try {
            for (const [randomValue, expected] of [[0, 10], [0.5, 15], [0.999999, 20]]) {
                random.returns(randomValue);
                let finished = false;
                const pending = boundedRandomDelay(10, 20).then(() => { finished = true; });
                await clock.tickAsync(expected - 1);
                assert.strictEqual(finished, false);
                await clock.tickAsync(1);
                await pending;
                assert.strictEqual(finished, true);
            }
        } finally {
            sandbox.restore();
        }
    });

    it("supports equal and zero bounds", async () => {
        const sandbox = createSandbox();
        const clock = sandbox.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            let finished = false;
            const pending = boundedRandomDelay(0, 0).then(() => { finished = true; });
            assert.strictEqual(finished, false);
            await clock.tickAsync(0);
            await pending;
            assert.strictEqual(finished, true);
        } finally {
            sandbox.restore();
        }
    });

    it("rejects invalid or reversed bounds", async () => {
        for (const [min, max] of [[-1, 1], [0, 0.5], [NaN, 1], [0, Infinity], [0, 2_147_483_648], [2, 1]]) {
            await assert.rejects(boundedRandomDelay(min, max), RangeError);
        }
    });

    it("passes the abort signal to the selected delay", async () => {
        const sandbox = createSandbox();
        const clock = sandbox.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            const controller = new AbortController();
            const pending = boundedRandomDelay(10, 20, controller.signal);
            const rejected = assert.rejects(pending, { name: "AbortError" });
            assert.strictEqual(clock.countTimers(), 1);
            controller.abort();
            await rejected;
            assert.strictEqual(clock.countTimers(), 0);
        } finally {
            sandbox.restore();
        }
    });
});
