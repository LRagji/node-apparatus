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
    type ISample,
    type ITileOperations,
    type ITileResolver,
    type TTimeTagRange
} from "../../src/index.js";

const config: IConfig = {
    logicalTilePrefix: "tile",
    tileTagSizeCount: 10n,
    tileTimeSizeInMilliseconds: 100n,
    shardNameWeightMap: new Map([["shard-a", 1], ["shard-b", 1]])
};
const resolver: ITileResolver = {
    resolveTileName: (prefix, tagId, time) => `${prefix}-${tagId / 10n}-${time / 100n}`
};
const key = { producer: "producer", counter: 1 };
const signal = () => new AbortController().signal;
const sample = (tagId: bigint, time: bigint): ISample => ({
    tagId, time, value: Number(time), meta: [1, 2, 255, 256, -7, 1.5]
});

describe("QueryRangeTask", () => {
    it("merges overlapping ranges, splits inclusive boundaries, and routes tiles to shards", async () => {
        const calls: Array<{
            shard: string;
            tiles: ReadonlyMap<string, TTimeTagRange[]>;
            version: bigint;
            key: typeof key;
        }> = [];
        const operation: Pick<ITileOperations, "queryRangeTileData"> = {
            async queryRangeTileData(shard, tiles, version, idempotencyKey) {
                calls.push({ shard, tiles, version, key: idempotencyKey });
                return [];
            }
        };
        const task = new QueryRangeTask(config, resolver, operation);
        const ranges = [
            { tagId: 1n, startTime: 50n, endTime: 100n },
            { tagId: 1n, startTime: 90n, endTime: 200n },
            { tagId: 2n, startTime: 99n, endTime: 99n },
            { tagId: 12n, startTime: 100n, endTime: 100n }
        ];
        const state = await task.initialize({ ranges, maxMvccVersion: 123n, idempotencyKey: key });
        ranges[0].startTime = 0n;
        const mapped = await task.step(state, { signal: signal() });
        assert.strictEqual(mapped.done, false);
        const result = await task.step(mapped.state, { signal: signal() });
        assert.strictEqual(result.done, true);

        const actual = new Map<string, TTimeTagRange[]>();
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
            { tagId: 1n, startTime: 50n, endTime: 99n },
            { tagId: 2n, startTime: 99n, endTime: 99n }
        ]);
        assert.deepStrictEqual(actual.get("tile-0-1"), [{ tagId: 1n, startTime: 100n, endTime: 199n }]);
        assert.deepStrictEqual(actual.get("tile-0-2"), [{ tagId: 1n, startTime: 200n, endTime: 200n }]);
        assert.deepStrictEqual(actual.get("tile-1-1"), [{ tagId: 12n, startTime: 100n, endTime: 100n }]);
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
            const task = new QueryRangeTask(config, resolver, {
                queryRangeTileData: async () => { throw new Error("unexpected query"); }
            });
            const state = await task.initialize({
                ranges: ranges.map(([startTime, endTime]) => ({ tagId: 1n, startTime, endTime })),
                maxMvccVersion: 1n,
                idempotencyKey: key
            });
            const mapped = await task.step(state, { signal: signal() });
            const planned = new Map<string, TTimeTagRange[]>();
            for (const [shard, tiles] of mapped.state.pendingQueries) {
                for (const [tile, tileRanges] of tiles) {
                    assert.strictEqual(shard, HRW(tile, config.shardNameWeightMap));
                    assert.strictEqual(planned.has(tile), false);
                    planned.set(tile, tileRanges);
                }
            }
            assert.deepStrictEqual(planned, new Map(expected.map(([tile, intervals]) => [
                tile, intervals.map(([startTime, endTime]) => ({ tagId: 1n, startTime, endTime }))
            ])));
        });
    }

    it("queries a shared tile once and returns only matching samples for each tag", async () => {
        const stored = [
            sample(1n, 15n), sample(1n, 20n), sample(1n, 21n),
            sample(2n, 15n), sample(2n, 25n), sample(3n, 25n)
        ];
        const calls: Array<ReadonlyMap<string, TTimeTagRange[]>> = [];
        const task = new QueryRangeTask(config, resolver, {
            async queryRangeTileData(_shard, tiles) {
                calls.push(tiles);
                return stored.filter(item => {
                    const tile = resolver.resolveTileName(
                        config.logicalTilePrefix, item.tagId, item.time,
                        config.tileTagSizeCount, config.tileTimeSizeInMilliseconds
                    );
                    return tiles.get(tile)?.some(range =>
                        range.tagId === item.tagId && range.startTime <= item.time && item.time <= range.endTime
                    ) ?? false;
                });
            }
        });
        const outcome = await new TaskFlowExecutionEngine().execute(task, {
            type: "input",
            input: {
                ranges: [
                    { tagId: 1n, startTime: 10n, endTime: 20n },
                    { tagId: 1n, startTime: 15n, endTime: 20n },
                    { tagId: 2n, startTime: 20n, endTime: 30n }
                ],
                maxMvccVersion: 1n,
                idempotencyKey: key
            }
        }, signal());
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].size, 1);
        assert.deepStrictEqual(calls[0].get("tile-0-0"), [
            { tagId: 1n, startTime: 10n, endTime: 20n },
            { tagId: 2n, startTime: 20n, endTime: 30n }
        ]);
        assert.deepStrictEqual(outcome, {
            status: "completed", result: { samples: [stored[0], stored[1], stored[4]] }
        });
    });

    it("returns overlapping requested samples once without collapsing distinct stored samples", async () => {
        const stored = [sample(1n, 99n), sample(1n, 100n), sample(1n, 100n), sample(1n, 101n)];
        const task = new QueryRangeTask(config, resolver, {
            async queryRangeTileData(_shard, tiles) {
                return stored.filter(item => {
                    const tile = resolver.resolveTileName(
                        config.logicalTilePrefix, item.tagId, item.time,
                        config.tileTagSizeCount, config.tileTimeSizeInMilliseconds
                    );
                    return tiles.get(tile)?.some(range =>
                        range.tagId === item.tagId && range.startTime <= item.time && item.time <= range.endTime
                    ) ?? false;
                });
            }
        });
        const engine = new TaskFlowExecutionEngine<{ queryRange: QueryRangeTask }>();
        engine.register("queryRange", task);
        const outcome = await engine.registeredExecute("queryRange", {
            type: "input",
            input: {
                ranges: [
                    { tagId: 1n, startTime: 99n, endTime: 100n },
                    { tagId: 1n, startTime: 100n, endTime: 100n }
                ],
                maxMvccVersion: 1n,
                idempotencyKey: key
            }
        }, signal());
        assert.strictEqual(outcome.status, "completed");
        if (outcome.status !== "completed") throw new Error("Expected completed outcome");
        assert.deepStrictEqual(outcome.result.samples.sort((a, b) => Number(a.time - b.time)), stored.slice(0, 3));
    });

    it("completes empty input and rejects invalid ranges", async () => {
        const operation = { queryRangeTileData: async () => { throw new Error("unexpected query"); } };
        const task = new QueryRangeTask(config, resolver, operation);
        const input: IQueryRangeInput = { ranges: [], maxMvccVersion: 1n, idempotencyKey: key };
        const outcome = await new TaskFlowExecutionEngine().execute(task, { type: "input", input }, signal());
        assert.deepStrictEqual(outcome, { status: "completed", result: { samples: [] } });
        for (const range of [
            { tagId: -1n, startTime: 0n, endTime: 1n },
            { tagId: 1n, startTime: -1n, endTime: 1n },
            { tagId: 1n, startTime: 2n, endTime: 1n }
        ]) {
            await assert.rejects(task.initialize({ ...input, ranges: [range] }), RangeError);
        }
    });

    it("queries shards in parallel and resumes pending shards with serialized results and metadata", async () => {
        const calls: string[] = [];
        const pending = new Map<string, (samples: ISample[]) => void>();
        let retry = false;
        const task = new QueryRangeTask(config, resolver, {
            queryRangeTileData(shard, _tiles, version, queryKey) {
                calls.push(shard);
                assert.strictEqual(version, 321n);
                assert.deepStrictEqual(queryKey, key);
                if (retry) return Promise.resolve([sample(2n, 200n)]);
                return new Promise(resolve => pending.set(shard, resolve));
            }
        });
        const initial = await task.initialize({ ranges: [], maxMvccVersion: 321n, idempotencyKey: key });
        const state = {
            ...initial,
            currentStep: 1,
            pendingQueries: [
                ["shard-a", [["tile-a", [{ tagId: 1n, startTime: 0n, endTime: 99n }]]]],
                ["shard-b", [["tile-b", [{ tagId: 2n, startTime: 200n, endTime: 299n }]]]]
            ] as typeof initial.pendingQueries
        };
        const engine = new TaskFlowExecutionEngine<{ queryRange: QueryRangeTask }>();
        engine.register("queryRange", task);
        const controller = new AbortController();
        const running = engine.registeredExecute("queryRange", {
            type: "checkpoint", checkpoint: { taskType: task.type, taskVersion: task.version, state }
        }, controller.signal);
        await Promise.resolve();
        assert.deepStrictEqual(calls, ["shard-a", "shard-b"]);
        controller.abort();
        pending.get("shard-a")!([sample(1n, 50n)]);
        const suspended = await running;
        assert.strictEqual(suspended.status, "suspended");
        if (suspended.status !== "suspended") throw new Error("Expected suspended outcome");
        assert.deepStrictEqual(suspended.checkpoint.state.pendingQueries.map(([shard]) => shard), ["shard-b"]);
        assert.deepStrictEqual(state.samples, []);
        pending.get("shard-b")!([sample(2n, 200n)]);
        retry = true;
        const checkpoint = deserializeBigInt<typeof suspended.checkpoint>(serializeBigInt(suspended.checkpoint));
        const outcome = await engine.registeredExecute("queryRange", { type: "checkpoint", checkpoint }, signal());
        assert.deepStrictEqual(calls, ["shard-a", "shard-b", "shard-b"]);
        assert.deepStrictEqual(outcome, {
            status: "completed", result: { samples: [sample(1n, 50n), sample(2n, 200n)] }
        });
    });

    it("propagates query errors", async () => {
        const error = new Error("query failed");
        const task = new QueryRangeTask(config, resolver, {
            queryRangeTileData: async () => { throw error; }
        });
        await assert.rejects(new TaskFlowExecutionEngine().execute(task, {
            type: "input",
            input: {
                ranges: [{ tagId: 1n, startTime: 0n, endTime: 1n }],
                maxMvccVersion: 1n,
                idempotencyKey: key
            }
        }, signal()), error);
    });

    it("rejects checkpoints with a different version", async () => {
        const task = new QueryRangeTask(config, resolver, {
            queryRangeTileData: async () => []
        });
        const state = await task.initialize({ ranges: [], maxMvccVersion: 1n, idempotencyKey: key });
        await assert.rejects(new TaskFlowExecutionEngine().execute(task, {
            type: "checkpoint", checkpoint: { taskType: task.type, taskVersion: task.version + 1, state }
        }, signal()), /Incompatible checkpoint/);
    });
});
