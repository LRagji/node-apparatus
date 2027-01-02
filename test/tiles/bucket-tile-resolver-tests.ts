import assert from "node:assert";
import { describe, it } from "node:test";
import {
    BucketTileResolver,
    QueryRangeTask,
    TaskFlowExecutionEngine,
    UpsertTask,
    type IConfig,
    type ITileOperations,
    type ITileRecord
} from "../../src/index.js";

describe("BucketTileResolver", () => {
    it("resolves coordinates to inclusive bucket starts in each dimension", () => {
        const resolver = new BucketTileResolver();
        const sizes = [10n, 100n, 5n];
        assert.strictEqual(resolver.resolveTileName("prefix", [9n, 199n, 4n], sizes), "prefix:0:100:0");
        assert.strictEqual(resolver.resolveTileName("prefix", [0n, 100n, 0n], sizes), "prefix:0:100:0");
        assert.strictEqual(resolver.resolveTileName("prefix", [10n, 200n, 5n], sizes), "prefix:10:200:5");
        assert.notStrictEqual(
            resolver.resolveTileName("prefix", [9n, 199n, 4n], sizes),
            resolver.resolveTileName("other", [9n, 199n, 4n], sizes)
        );
    });

    it("supports arbitrary dimensions and large bigint coordinates", () => {
        const resolver = new BucketTileResolver();
        const coordinate = 10n ** 30n + 9n;
        assert.strictEqual(resolver.resolveTileName("p", [coordinate], [10n]), `p:${10n ** 30n}`);
        assert.strictEqual(resolver.resolveTileName("p", [0n, 10n, 20n, 30n], [1n, 10n, 10n, 20n]), "p:0:10:20:20");
    });

    it("rejects mismatched dimensions, negative coordinates, and non-positive tile sizes", () => {
        const resolver = new BucketTileResolver();
        for (const [coordinates, sizes] of [
            [[], []], [[1n], [1n, 1n]], [[1n, 2n], [1n]],
            [[-1n], [1n]], [[0n], [0n]], [[0n], [-1n]]
        ]) {
            assert.throws(() => resolver.resolveTileName("p", coordinates, sizes), RangeError);
        }
    });

    it("uses the default resolver consistently for upsert and range query", async () => {
        interface TestRecord extends ITileRecord {
            label: string;
        }
        const config: IConfig = {
            tileSizes: [10n, 100n, 5n],
            shardNameWeightMap: new Map([["shard-a", 1], ["shard-b", 1]])
        };
        const stored = new Map<string, TestRecord[]>();
        const operations: ITileOperations<TestRecord> = {
            async upsertTileData(shard, tiles) {
                for (const [tile, records] of tiles) stored.set(JSON.stringify([shard, tile]), records);
                return [];
            },
            async queryRangeTileData(shard, tiles) {
                const results: TestRecord[] = [];
                for (const [tile, ranges] of tiles) {
                    for (const record of stored.get(JSON.stringify([shard, tile])) ?? []) {
                        if (ranges.some(range => record.coordinates.every(
                            (coordinate, index) => range.start[index] <= coordinate && coordinate <= range.end[index]
                        ))) results.push(record);
                    }
                }
                return results;
            }
        };
        const records: TestRecord[] = [
            { coordinates: [9n, 99n, 4n], label: "first" },
            { coordinates: [10n, 100n, 5n], label: "second" }
        ];
        const idempotencyKey = { producer: "test", counter: 1 };
        const engine = new TaskFlowExecutionEngine();
        const signal = new AbortController().signal;
        const upsert = await engine.execute(new UpsertTask(config, operations), {
            type: "input", input: { records, idempotencyKey }
        }, signal);
        assert.deepStrictEqual(upsert, { status: "completed", result: { failedRecords: [] } });
        const query = await engine.execute(new QueryRangeTask(config, operations), {
            type: "input",
            input: {
                ranges: [{ start: [9n, 99n, 4n], end: [10n, 100n, 5n] }],
                maxMvccVersion: 1n,
                idempotencyKey
            }
        }, signal);
        assert.strictEqual(query.status, "completed");
        if (query.status !== "completed") throw new Error("Expected completed outcome");
        assert.deepStrictEqual(query.result.records.sort((a, b) => a.label.localeCompare(b.label)), records);
    });
});
