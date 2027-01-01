import assert from "node:assert";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import { bucketFind, bucketFindBigInt, HRW } from "../../src/bucket-algo/index.js";

describe("Bucket algorithm", () => {
    describe("bucketFind", () => {
        it("returns the bucket start for IDs below, at, and between boundaries", () => {
            assert.strictEqual(bucketFind(0, 10), 0);
            assert.strictEqual(bucketFind(9, 10), 0);
            assert.strictEqual(bucketFind(10, 10), 10);
            assert.strictEqual(bucketFind(19, 10), 10);
            assert.strictEqual(bucketFind(20, 10), 20);
        });

        it("supports a bucket width of one", () => {
            assert.strictEqual(bucketFind(42, 1), 42);
        });
    });

    describe("bucketFindBigInt", () => {
        it("returns the bucket start for IDs below, at, and between boundaries", () => {
            assert.strictEqual(bucketFindBigInt(0n, 10n), 0n);
            assert.strictEqual(bucketFindBigInt(9n, 10n), 0n);
            assert.strictEqual(bucketFindBigInt(10n, 10n), 10n);
            assert.strictEqual(bucketFindBigInt(19n, 10n), 10n);
            assert.strictEqual(bucketFindBigInt(20n, 10n), 20n);
        });

        it("preserves precision for IDs larger than Number.MAX_SAFE_INTEGER", () => {
            assert.strictEqual(
                bucketFindBigInt(9007199254740999n, 10n),
                9007199254740990n
            );
        });

        it("supports a bucket width of one", () => {
            assert.strictEqual(bucketFindBigInt(42n, 1n), 42n);
        });
    });

    describe("HRW", () => {
        it("selects deterministically regardless of shard insertion order", () => {
            const shards = new Map([["a", 1], ["b", 2], ["c", 3]]);
            const reversed = new Map([...shards].reverse());

            for (let i = 0; i < 100; i++) {
                const item = `item-${i}`;
                const selected = HRW(item, shards);
                assert.ok(shards.has(selected));
                assert.strictEqual(HRW(item, shards), selected);
                assert.strictEqual(HRW(item, reversed), selected);
            }
        });

        it("assigns items in proportion to shard weights", () => {
            const shards = new Map([["a", 1], ["b", 3]]);
            let bCount = 0;
            for (let i = 0; i < 4000; i++) {
                if (HRW(`item-${i}`, shards) === "b") bCount++;
            }
            assert.ok(bCount > 2800 && bCount < 3200, `b received ${bCount} items`);
        });

        it("only moves items to a shard when its weight increases", () => {
            const original = new Map([["a", 1], ["b", 1]]);
            const increased = new Map([["a", 1], ["b", 4]]);
            let moved = 0;
            for (let i = 0; i < 500; i++) {
                const item = `item-${i}`;
                const before = HRW(item, original);
                const after = HRW(item, increased);
                if (before !== after) {
                    moved++;
                    assert.strictEqual(after, "b");
                }
            }
            assert.ok(moved > 0);
        });

        it("only moves items to an added shard or away from a removed shard", () => {
            const original = new Map([["a", 1], ["b", 2]]);
            const expanded = new Map([...original, ["c", 3] as [string, number]]);
            let moved = 0;
            for (let i = 0; i < 500; i++) {
                const item = `item-${i}`;
                const before = HRW(item, original);
                const after = HRW(item, expanded);
                if (before !== after) {
                    moved++;
                    assert.strictEqual(after, "c");
                }
            }
            assert.ok(moved > 0);
        });

        it("supports extreme positive finite weights", () => {
            const shards = new Map([["small", Number.MIN_VALUE], ["large", Number.MAX_VALUE]]);
            assert.strictEqual(HRW("item", shards), "large");
            assert.strictEqual(HRW("", new Map([["", 1]])), "");
        });

        it("caches uniform values per item and shard and reuses them across weight changes", () => {
            const cache = new Map<string, number>();
            const shards = new Map([["a", 1], ["b", 3]]);
            const expected = HRW("item", shards);

            assert.strictEqual(HRW("item", shards, cache), expected);
            assert.strictEqual(cache.size, 2);
            const key = JSON.stringify(["item", "a"]);
            const uniform = cache.get(key);
            const hash = createHash("sha256").update(key).digest();
            assert.strictEqual(uniform, (hash.readUIntBE(0, 6) + 1) / (2 ** 48 + 1));

            shards.set("a", 5);
            assert.strictEqual(HRW("item", shards, cache), HRW("item", shards));
            assert.strictEqual(cache.get(key), uniform);
            assert.strictEqual(HRW("other", shards, cache), HRW("other", shards));
            assert.strictEqual(cache.size, 4);
        });

        it("uses preloaded uniform values and fills cache misses", () => {
            const cache = new Map<string, number>([
                [JSON.stringify(["item", "a"]), 0.9],
                [JSON.stringify(["item", "b"]), 0.1],
            ]);
            assert.strictEqual(HRW("item", new Map([["a", 1], ["b", 1]]), cache), "a");
            HRW("item", new Map([["a", 1], ["c", 1]]), cache);
            assert.strictEqual(cache.size, 3);
        });

        it("rejects invalid cached uniform values", () => {
            for (const value of [0, 1, -1, 2, NaN, Infinity, -Infinity, undefined]) {
                const cache = new Map([[JSON.stringify(["item", "a"]), value]]);
                assert.throws(() => HRW("item", new Map([["a", 1]]), cache), RangeError);
            }
        });

        it("rejects empty shard maps and invalid weights", () => {
            assert.throws(() => HRW("item", new Map()), RangeError);
            for (const weight of [0, -1, NaN, Infinity, -Infinity]) {
                assert.throws(() => HRW("item", new Map([["a", weight]])), RangeError);
            }
        });
    });
});
