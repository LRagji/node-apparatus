import assert from "node:assert";
import { describe, it } from "node:test";

import { bucketFind, bucketFindBigInt } from "../../src/bucket-algo/index.js";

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
});
