import assert from "node:assert";
import { describe, it } from "node:test";
import {
    HRW,
    QueryRangeTask,
    TaskFlowExecutionEngine,
    deserializeBigInt,
    serializeBigInt,
    type IConfig,
    type IQueryRangeInput,
    type ITileRecord,
    type ITileOperations,
    type ITileResolver,
    type TTileRange
} from "../../src/index.js";

const config: IConfig = {
    logicalTilePrefix: "tile",
    tileSizeX: 10n,
    tileSizeY: 100n,
    shardNameWeightMap: new Map([["shard-a", 1], ["shard-b", 1]])
};
const resolver: ITileResolver = {
    resolveTileName: (prefix, dimensionX, dimensionY) => `${prefix}-${dimensionX / 10n}-${dimensionY / 100n}`
};
const key = { producer: "producer", counter: 1 };
const signal = () => new AbortController().signal;
interface TestRecord extends ITileRecord {
    label: string;
    details: { readings: number[]; sequence: bigint };
}
const record = (dimensionX: bigint, dimensionY: bigint): TestRecord => ({
    dimensionX, dimensionY, label: `record-${dimensionX}-${dimensionY}`,
    details: { readings: [1, 2, 255, 256, -7, 1.5], sequence: dimensionY }
});

describe("QueryRangeTask", () => {
    it("merges overlapping ranges, splits inclusive boundaries, and routes tiles to shards", async () => {
        const calls: Array<{
            shard: string;
            tiles: ReadonlyMap<string, TTileRange[]>;
            version: bigint;
            key: typeof key;
        }> = [];
        const operation: Pick<ITileOperations<TestRecord>, "queryRangeTileData"> = {
            async queryRangeTileData(shard, tiles, version, idempotencyKey) {
                calls.push({ shard, tiles, version, key: idempotencyKey });
                return [];
            }
        };
        const task = new QueryRangeTask<TestRecord>(config, resolver, operation);
        const ranges = [
            { dimensionX: 1n, startY: 50n, endY: 100n },
            { dimensionX: 1n, startY: 90n, endY: 200n },
            { dimensionX: 2n, startY: 99n, endY: 99n },
            { dimensionX: 12n, startY: 100n, endY: 100n }
        ];
        const state = await task.initialize({ ranges, maxMvccVersion: 123n, idempotencyKey: key });
        ranges[0].startY = 0n;
        const mapped = await task.step(state, { signal: signal() });
        assert.strictEqual(mapped.done, false);
        const result = await task.step(mapped.state, { signal: signal() });
        assert.strictEqual(result.done, true);

        const actual = new Map<string, TTileRange[]>();
        for (const call of calls) {
            assert.strictEqual(call.version, 123n);
            assert.deepStrictEqual(call.key, key);
            for (const [tile, tileRanges] of call.tiles) {
                assert.strictEqual(call.shard, HRW(tile, config.shardNameWeightMap));
                assert.strictEqual(actual.has(tile), false);
                actual.set(tile, tileRanges);
            }
        }
        assert.deepStrictEqual(actual.get("tile-0-0"), [
            { dimensionX: 1n, startY: 50n, endY: 99n },
            { dimensionX: 2n, startY: 99n, endY: 99n }
        ]);
        assert.deepStrictEqual(actual.get("tile-0-1"), [{ dimensionX: 1n, startY: 100n, endY: 199n }]);
        assert.deepStrictEqual(actual.get("tile-0-2"), [{ dimensionX: 1n, startY: 200n, endY: 200n }]);
        assert.deepStrictEqual(actual.get("tile-1-1"), [{ dimensionX: 12n, startY: 100n, endY: 100n }]);
        assert.strictEqual(actual.size, 4);
    });

    const planningCases: Array<{
        name: string;
        ranges: Array<[bigint, bigint]>;
        expected: Array<[string, Array<[bigint, bigint]>]>;
    }> = [
        {
            name: "deduplicates identical and nested ranges",
            ranges: [[20n, 30n], [10n, 40n], [10n, 40n], [15n, 25n]],
            expected: [["tile-0-0", [[10n, 40n]]]]
        },
        {
            name: "merges unsorted chained overlaps",
            ranges: [[30n, 50n], [10n, 25n], [20n, 35n]],
            expected: [["tile-0-0", [[10n, 50n]]]]
        },
        {
            name: "merges adjacent ranges within a tile",
            ranges: [[21n, 30n], [10n, 20n]],
            expected: [["tile-0-0", [[10n, 30n]]]]
        },
        {
            name: "merges adjacent ranges across a tile boundary",
            ranges: [[100n, 103n], [98n, 99n]],
            expected: [["tile-0-0", [[98n, 99n]]], ["tile-0-1", [[100n, 103n]]]]
        },
        {
            name: "preserves disjoint ranges within a tile",
            ranges: [[22n, 30n], [10n, 20n]],
            expected: [["tile-0-0", [[10n, 20n], [22n, 30n]]]]
        }
    ];

    for (const { name, ranges, expected } of planningCases) {
        it(name, async () => {
            const task = new QueryRangeTask<TestRecord>(config, resolver, {
                queryRangeTileData: async () => { throw new Error("unexpected query"); }
            });
            const state = await task.initialize({
                ranges: ranges.map(([startY, endY]) => ({ dimensionX: 1n, startY, endY })),
                maxMvccVersion: 1n,
                idempotencyKey: key
            });
            const mapped = await task.step(state, { signal: signal() });
            const planned = new Map<string, TTileRange[]>();
            for (const [shard, tiles] of mapped.state.pendingQueries) {
                for (const [tile, tileRanges] of tiles) {
                    assert.strictEqual(shard, HRW(tile, config.shardNameWeightMap));
                    assert.strictEqual(planned.has(tile), false);
                    planned.set(tile, tileRanges);
                }
            }
            assert.deepStrictEqual(planned, new Map(expected.map(([tile, intervals]) => [
                tile, intervals.map(([startY, endY]) => ({ dimensionX: 1n, startY, endY }))
            ])));
        });
    }

    it("queries a shared tile once and returns only matching records for each X coordinate", async () => {
        const stored = [
            record(1n, 15n), record(1n, 20n), record(1n, 21n),
            record(2n, 15n), record(2n, 25n), record(3n, 25n)
        ];
        const calls: Array<ReadonlyMap<string, TTileRange[]>> = [];
        const task = new QueryRangeTask<TestRecord>(config, resolver, {
            async queryRangeTileData(_shard, tiles) {
                calls.push(tiles);
                return stored.filter(item => {
                    const tile = resolver.resolveTileName(
                        config.logicalTilePrefix, item.dimensionX, item.dimensionY,
                        config.tileSizeX, config.tileSizeY
                    );
                    return tiles.get(tile)?.some(range =>
                        range.dimensionX === item.dimensionX && range.startY <= item.dimensionY && item.dimensionY <= range.endY
                    ) ?? false;
                });
            }
        });
        const outcome = await new TaskFlowExecutionEngine().execute(task, {
            type: "input",
            input: {
                ranges: [
                    { dimensionX: 1n, startY: 10n, endY: 20n },
                    { dimensionX: 1n, startY: 15n, endY: 20n },
                    { dimensionX: 2n, startY: 20n, endY: 30n }
                ],
                maxMvccVersion: 1n,
                idempotencyKey: key
            }
        }, signal());
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].size, 1);
        assert.deepStrictEqual(calls[0].get("tile-0-0"), [
            { dimensionX: 1n, startY: 10n, endY: 20n },
            { dimensionX: 2n, startY: 20n, endY: 30n }
        ]);
        assert.deepStrictEqual(outcome, {
            status: "completed", result: { records: [stored[0], stored[1], stored[4]] }
        });
    });

    it("returns overlapping requested records once without collapsing distinct stored records", async () => {
        const stored = [record(1n, 99n), record(1n, 100n), record(1n, 100n), record(1n, 101n)];
        const task = new QueryRangeTask<TestRecord>(config, resolver, {
            async queryRangeTileData(_shard, tiles) {
                return stored.filter(item => {
                    const tile = resolver.resolveTileName(
                        config.logicalTilePrefix, item.dimensionX, item.dimensionY,
                        config.tileSizeX, config.tileSizeY
                    );
                    return tiles.get(tile)?.some(range =>
                        range.dimensionX === item.dimensionX && range.startY <= item.dimensionY && item.dimensionY <= range.endY
                    ) ?? false;
                });
            }
        });
        const engine = new TaskFlowExecutionEngine<{ queryRange: QueryRangeTask<TestRecord> }>();
        engine.register("queryRange", task);
        const outcome = await engine.registeredExecute("queryRange", {
            type: "input",
            input: {
                ranges: [
                    { dimensionX: 1n, startY: 99n, endY: 100n },
                    { dimensionX: 1n, startY: 100n, endY: 100n }
                ],
                maxMvccVersion: 1n,
                idempotencyKey: key
            }
        }, signal());
        assert.strictEqual(outcome.status, "completed");
        if (outcome.status !== "completed") throw new Error("Expected completed outcome");
        assert.deepStrictEqual(outcome.result.records.sort((a, b) => Number(a.dimensionY - b.dimensionY)), stored.slice(0, 3));
    });

    it("completes empty input and rejects invalid ranges", async () => {
        const operation = { queryRangeTileData: async () => { throw new Error("unexpected query"); } };
        const task = new QueryRangeTask<TestRecord>(config, resolver, operation);
        const input: IQueryRangeInput = { ranges: [], maxMvccVersion: 1n, idempotencyKey: key };
        const outcome = await new TaskFlowExecutionEngine().execute(task, { type: "input", input }, signal());
        assert.deepStrictEqual(outcome, { status: "completed", result: { records: [] } });
        for (const range of [
            { dimensionX: -1n, startY: 0n, endY: 1n },
            { dimensionX: 1n, startY: -1n, endY: 1n },
            { dimensionX: 1n, startY: 2n, endY: 1n }
        ]) {
            await assert.rejects(task.initialize({ ...input, ranges: [range] }), RangeError);
        }
    });

    it("queries shards in parallel and resumes with serialized consumer-defined fields", async () => {
        const calls: string[] = [];
        const pending = new Map<string, (records: TestRecord[]) => void>();
        let retry = false;
        const task = new QueryRangeTask<TestRecord>(config, resolver, {
            queryRangeTileData(shard, _tiles, version, queryKey) {
                calls.push(shard);
                assert.strictEqual(version, 321n);
                assert.deepStrictEqual(queryKey, key);
                if (retry) return Promise.resolve([record(2n, 200n)]);
                return new Promise<TestRecord[]>(resolve => pending.set(shard, resolve));
            }
        });
        const initial = await task.initialize({ ranges: [], maxMvccVersion: 321n, idempotencyKey: key });
        const state = {
            ...initial,
            currentStep: 1,
            pendingQueries: [
                ["shard-a", [["tile-a", [{ dimensionX: 1n, startY: 0n, endY: 99n }]]]],
                ["shard-b", [["tile-b", [{ dimensionX: 2n, startY: 200n, endY: 299n }]]]]
            ] as typeof initial.pendingQueries
        };
        const engine = new TaskFlowExecutionEngine<{ queryRange: QueryRangeTask<TestRecord> }>();
        engine.register("queryRange", task);
        const controller = new AbortController();
        const running = engine.registeredExecute("queryRange", {
            type: "checkpoint", checkpoint: { taskType: task.type, taskVersion: task.version, state }
        }, controller.signal);
        await Promise.resolve();
        assert.deepStrictEqual(calls, ["shard-a", "shard-b"]);
        controller.abort();
        pending.get("shard-a")!([record(1n, 50n)]);
        const suspended = await running;
        assert.strictEqual(suspended.status, "suspended");
        if (suspended.status !== "suspended") throw new Error("Expected suspended outcome");
        assert.deepStrictEqual(suspended.checkpoint.state.pendingQueries.map(([shard]) => shard), ["shard-b"]);
        assert.deepStrictEqual(state.records, []);
        pending.get("shard-b")!([record(2n, 200n)]);
        retry = true;
        const checkpoint = deserializeBigInt<typeof suspended.checkpoint>(serializeBigInt(suspended.checkpoint));
        const outcome = await engine.registeredExecute("queryRange", { type: "checkpoint", checkpoint }, signal());
        assert.deepStrictEqual(calls, ["shard-a", "shard-b", "shard-b"]);
        assert.deepStrictEqual(outcome, {
            status: "completed", result: { records: [record(1n, 50n), record(2n, 200n)] }
        });
        if (outcome.status !== "completed") throw new Error("Expected completed outcome");
        assert.strictEqual(outcome.result.records[0].details.sequence, 50n);
    });

    it("propagates query errors", async () => {
        const error = new Error("query failed");
        const task = new QueryRangeTask<TestRecord>(config, resolver, {
            queryRangeTileData: async () => { throw error; }
        });
        await assert.rejects(new TaskFlowExecutionEngine().execute(task, {
            type: "input",
            input: {
                ranges: [{ dimensionX: 1n, startY: 0n, endY: 1n }],
                maxMvccVersion: 1n,
                idempotencyKey: key
            }
        }, signal()), error);
    });

    it("rejects checkpoints with a different version", async () => {
        const task = new QueryRangeTask<TestRecord>(config, resolver, {
            queryRangeTileData: async () => []
        });
        const state = await task.initialize({ ranges: [], maxMvccVersion: 1n, idempotencyKey: key });
        await assert.rejects(new TaskFlowExecutionEngine().execute(task, {
            type: "checkpoint", checkpoint: { taskType: task.type, taskVersion: task.version + 1, state }
        }, signal()), /Incompatible checkpoint/);
    });
});
