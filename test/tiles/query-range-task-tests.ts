import assert from "node:assert";
import { describe, it } from "node:test";
import {
    HRW,
    BoundedMap,
    deriveConfig,
    QueryRangeTask,
    UpsertTask,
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
    tileSizes: [10n, 100n],
    shardNameWeightMap: new Map([["shard-a", 1], ["shard-b", 1]])
};
const prefix = deriveConfig(config).logicalTilePrefix;
const resolver: ITileResolver = {
    resolveTileName: (prefix, coordinates, sizes) => `${prefix}-${coordinates.map((value, index) => value / sizes[index]).join("-")}`
};
const key = { producer: "producer", counter: 1 };
const signal = () => new AbortController().signal;
interface TestRecord extends ITileRecord {
    label: string;
    details: { readings: number[]; sequence: bigint };
}
const record = (dimensionX: bigint, dimensionY: bigint): TestRecord => ({
    coordinates: [dimensionX, dimensionY], label: `record-${dimensionX}-${dimensionY}`,
    details: { readings: [1, 2, 255, 256, -7, 1.5], sequence: dimensionY }
});

describe("QueryRangeTask", () => {
    it("uses the same tile namespace as upserts and changes it when tile sizes change", async () => {
        const tileNames: string[] = [];
        for (const tileSizes of [[10n, 100n], [20n, 100n]]) {
            const currentConfig: IConfig = { ...config, tileSizes };
            const upsertCache = new BoundedMap<string, number>(10);
            const queryCache = new BoundedMap<string, number>(10);
            const upsert = new UpsertTask<TestRecord>(currentConfig, { upsertTileData: async () => [] }, upsertCache, resolver);
            const query = new QueryRangeTask<TestRecord>(currentConfig, { queryRangeTileData: async () => [] }, queryCache, resolver);
            const upsertState = await upsert.initialize({ records: [record(1n, 10n)], idempotencyKey: key });
            const queryState = await query.initialize({
                ranges: [{ start: [1n, 10n], end: [1n, 10n] }], maxMvccVersion: 1n, idempotencyKey: key
            });
            const upsertPlan = await upsert.step(upsertState, { signal: signal() });
            const queryPlan = await query.step(queryState, { signal: signal() });
            const upsertTile = upsertPlan.state.tileToRecordIndexMap[0][0];
            const queryTile = queryPlan.state.pendingQueries[0][1][0][0];
            assert.strictEqual(upsertTile, queryTile);
            assert.ok(upsertTile.startsWith(deriveConfig(currentConfig).logicalTilePrefix));
            assert.strictEqual(upsertCache.size, currentConfig.shardNameWeightMap.size);
            assert.strictEqual(queryCache.size, currentConfig.shardNameWeightMap.size);
            tileNames.push(upsertTile);
        }
        assert.notStrictEqual(tileNames[0], tileNames[1]);
    });

    it("keeps its namespace and boundaries stable if the caller mutates tile sizes", async () => {
        const tileSizes = [10n, 100n];
        const task = new QueryRangeTask<TestRecord>({ ...config, tileSizes }, {
            queryRangeTileData: async () => []
        }, undefined, resolver);
        tileSizes[0] = 20n;
        const state = await task.initialize({
            ranges: [{ start: [9n, 0n], end: [10n, 0n] }],
            maxMvccVersion: 1n, idempotencyKey: key
        });
        const mapped = await task.step(state, { signal: signal() });
        const tiles = new Map(mapped.state.pendingQueries.flatMap(([, shardTiles]) => shardTiles));
        assert.deepStrictEqual(tiles.get(`${prefix}-0-0`), [{ start: [9n, 0n], end: [9n, 0n] }]);
        assert.deepStrictEqual(tiles.get(`${prefix}-1-0`), [{ start: [10n, 0n], end: [10n, 0n] }]);
        assert.strictEqual(tiles.size, 2);
    });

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
        const task = new QueryRangeTask<TestRecord>(config, operation, undefined, resolver);
        const ranges = [
            { start: [1n, 50n], end: [1n, 100n] },
            { start: [1n, 90n], end: [1n, 200n] },
            { start: [2n, 99n], end: [2n, 99n] },
            { start: [12n, 100n], end: [12n, 100n] }
        ];
        const state = await task.initialize({ ranges, maxMvccVersion: 123n, idempotencyKey: key });
        ranges[0].start[1] = 0n;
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
        assert.deepStrictEqual(actual.get(`${prefix}-0-0`), [
            { start: [1n, 50n], end: [1n, 99n] },
            { start: [2n, 99n], end: [2n, 99n] }
        ]);
        assert.deepStrictEqual(actual.get(`${prefix}-0-1`), [{ start: [1n, 100n], end: [1n, 199n] }]);
        assert.deepStrictEqual(actual.get(`${prefix}-0-2`), [{ start: [1n, 200n], end: [1n, 200n] }]);
        assert.deepStrictEqual(actual.get(`${prefix}-1-1`), [{ start: [12n, 100n], end: [12n, 100n] }]);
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
            expected: [[`${prefix}-0-0`, [[10n, 40n]]]]
        },
        {
            name: "merges unsorted chained overlaps",
            ranges: [[30n, 50n], [10n, 25n], [20n, 35n]],
            expected: [[`${prefix}-0-0`, [[10n, 50n]]]]
        },
        {
            name: "merges adjacent ranges within a tile",
            ranges: [[21n, 30n], [10n, 20n]],
            expected: [[`${prefix}-0-0`, [[10n, 30n]]]]
        },
        {
            name: "merges adjacent ranges across a tile boundary",
            ranges: [[100n, 103n], [98n, 99n]],
            expected: [[`${prefix}-0-0`, [[98n, 99n]]], [`${prefix}-0-1`, [[100n, 103n]]]]
        },
        {
            name: "preserves disjoint ranges within a tile",
            ranges: [[22n, 30n], [10n, 20n]],
            expected: [[`${prefix}-0-0`, [[10n, 20n], [22n, 30n]]]]
        }
    ];

    for (const { name, ranges, expected } of planningCases) {
        it(name, async () => {
            const task = new QueryRangeTask<TestRecord>(config, {
                queryRangeTileData: async () => { throw new Error("unexpected query"); }
            }, undefined, resolver);
            const state = await task.initialize({
                ranges: ranges.map(([startY, endY]) => ({ start: [1n, startY], end: [1n, endY] })),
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
                tile, intervals.map(([startY, endY]) => ({ start: [1n, startY], end: [1n, endY] }))
            ])));
        });
    }

    it("queries a shared tile once and returns only matching records for each X coordinate", async () => {
        const stored = [
            record(1n, 15n), record(1n, 20n), record(1n, 21n),
            record(2n, 15n), record(2n, 25n), record(3n, 25n)
        ];
        const calls: Array<ReadonlyMap<string, TTileRange[]>> = [];
        const task = new QueryRangeTask<TestRecord>(config, {
            async queryRangeTileData(_shard, tiles) {
                calls.push(tiles);
                return stored.filter(item => {
                    const tile = resolver.resolveTileName(
                        prefix, item.coordinates, config.tileSizes
                    );
                    return tiles.get(tile)?.some(range =>
                        item.coordinates.every((coordinate, index) => range.start[index] <= coordinate && coordinate <= range.end[index])
                    ) ?? false;
                });
            }
        }, undefined, resolver);
        const outcome = await new TaskFlowExecutionEngine().execute(task, {
            type: "input",
            input: {
                ranges: [
                    { start: [1n, 10n], end: [1n, 20n] },
                    { start: [1n, 15n], end: [1n, 20n] },
                    { start: [2n, 20n], end: [2n, 30n] }
                ],
                maxMvccVersion: 1n,
                idempotencyKey: key
            }
        }, signal());
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].size, 1);
        assert.deepStrictEqual(calls[0].get(`${prefix}-0-0`), [
            { start: [1n, 10n], end: [1n, 20n] },
            { start: [2n, 20n], end: [2n, 30n] }
        ]);
        assert.deepStrictEqual(outcome, {
            status: "completed", result: { records: [stored[0], stored[1], stored[4]] }
        });
    });

    it("returns overlapping requested records once without collapsing distinct stored records", async () => {
        const stored = [record(1n, 99n), record(1n, 100n), record(1n, 100n), record(1n, 101n)];
        const task = new QueryRangeTask<TestRecord>(config, {
            async queryRangeTileData(_shard, tiles) {
                return stored.filter(item => {
                    const tile = resolver.resolveTileName(
                        prefix, item.coordinates, config.tileSizes
                    );
                    return tiles.get(tile)?.some(range =>
                        item.coordinates.every((coordinate, index) => range.start[index] <= coordinate && coordinate <= range.end[index])
                    ) ?? false;
                });
            }
        }, undefined, resolver);
        const engine = new TaskFlowExecutionEngine<{ queryRange: QueryRangeTask<TestRecord> }>();
        engine.register("queryRange", task);
        const outcome = await engine.registeredExecute("queryRange", {
            type: "input",
            input: {
                ranges: [
                    { start: [1n, 99n], end: [1n, 100n] },
                    { start: [1n, 100n], end: [1n, 100n] }
                ],
                maxMvccVersion: 1n,
                idempotencyKey: key
            }
        }, signal());
        assert.strictEqual(outcome.status, "completed");
        if (outcome.status !== "completed") throw new Error("Expected completed outcome");
        assert.deepStrictEqual(outcome.result.records.sort((a, b) => Number(a.coordinates[1] - b.coordinates[1])), stored.slice(0, 3));
    });

    it("splits a three-dimensional range across every intersecting tile", async () => {
        const config3: IConfig = { ...config, tileSizes: [10n, 100n, 5n] };
        const task = new QueryRangeTask<TestRecord>(config3, {
            queryRangeTileData: async () => { throw new Error("unexpected query"); }
        }, undefined, resolver);
        const state = await task.initialize({
            ranges: [{ start: [8n, 98n, 3n], end: [11n, 101n, 6n] }],
            maxMvccVersion: 1n, idempotencyKey: key
        });
        const mapped = await task.step(state, { signal: signal() });
        const actual = new Map<string, TTileRange[]>();
        for (const [shard, tiles] of mapped.state.pendingQueries) {
            for (const [tile, ranges] of tiles) {
                assert.strictEqual(shard, HRW(tile, config3.shardNameWeightMap));
                assert.strictEqual(actual.has(tile), false);
                actual.set(tile, ranges);
            }
        }
        assert.strictEqual(actual.size, 8);
        for (const x of [[8n, 9n], [10n, 11n]])
            for (const y of [[98n, 99n], [100n, 101n]])
                for (const z of [[3n, 4n], [5n, 6n]]) {
                    const start = [x[0], y[0], z[0]];
                    const end = [x[1], y[1], z[1]];
                    const tile = resolver.resolveTileName(deriveConfig(config3).logicalTilePrefix, start, config3.tileSizes);
                    assert.deepStrictEqual(actual.get(tile), [{ start, end }]);
                }
    });

    it("supports one-dimensional ranges", async () => {
        const config1: IConfig = { ...config, tileSizes: [10n] };
        const prefix = deriveConfig(config1).logicalTilePrefix;
        const task = new QueryRangeTask<TestRecord>(config1, { queryRangeTileData: async () => [] }, undefined, resolver);
        const state = await task.initialize({
            ranges: [{ start: [8n], end: [11n] }], maxMvccVersion: 1n, idempotencyKey: key
        });
        const planned = await task.step(state, { signal: signal() });
        const tiles = new Map(planned.state.pendingQueries.flatMap(([, shardTiles]) => shardTiles));
        assert.deepStrictEqual(tiles.get(`${prefix}-0`), [{ start: [8n], end: [9n] }]);
        assert.deepStrictEqual(tiles.get(`${prefix}-1`), [{ start: [10n], end: [11n] }]);
        assert.strictEqual(tiles.size, 2);
    });

    it("plans ranges with more than three dimensions", async () => {
        const config4: IConfig = { ...config, tileSizes: [10n, 10n, 10n, 10n] };
        const prefix = deriveConfig(config4).logicalTilePrefix;
        const task = new QueryRangeTask<TestRecord>(config4, { queryRangeTileData: async () => [] }, undefined, resolver);
        const state = await task.initialize({
            ranges: [{ start: [1n, 2n, 3n, 9n], end: [1n, 2n, 3n, 10n] }],
            maxMvccVersion: 1n, idempotencyKey: key
        });
        const planned = await task.step(state, { signal: signal() });
        const tiles = new Map(planned.state.pendingQueries.flatMap(([, shardTiles]) => shardTiles));
        assert.deepStrictEqual(tiles.get(`${prefix}-0-0-0-0`), [{ start: [1n, 2n, 3n, 9n], end: [1n, 2n, 3n, 9n] }]);
        assert.deepStrictEqual(tiles.get(`${prefix}-0-0-0-1`), [{ start: [1n, 2n, 3n, 10n], end: [1n, 2n, 3n, 10n] }]);
        assert.strictEqual(tiles.size, 2);
    });

    it("preserves the union of overlapping non-rectangular regions", async () => {
        const config3: IConfig = { ...config, tileSizes: [10n, 10n, 10n] };
        const stored: TestRecord[] = [
            { ...record(0n, 0n), coordinates: [0n, 0n, 0n] },
            { ...record(1n, 1n), coordinates: [1n, 1n, 1n] },
            { ...record(2n, 2n), coordinates: [2n, 2n, 1n] },
            { ...record(2n, 0n), coordinates: [2n, 0n, 1n] }
        ];
        const task = new QueryRangeTask<TestRecord>(config3, {
            async queryRangeTileData(_shard, tiles) {
                return stored.filter(item => {
                    const tile = resolver.resolveTileName(deriveConfig(config3).logicalTilePrefix, item.coordinates, config3.tileSizes);
                    return tiles.get(tile)?.some(range => item.coordinates.every(
                        (coordinate, index) => range.start[index] <= coordinate && coordinate <= range.end[index]
                    )) ?? false;
                });
            }
        }, undefined, resolver);
        const outcome = await new TaskFlowExecutionEngine().execute(task, {
            type: "input",
            input: {
                ranges: [
                    { start: [0n, 0n, 0n], end: [1n, 1n, 1n] },
                    { start: [1n, 1n, 0n], end: [2n, 2n, 1n] }
                ],
                maxMvccVersion: 1n, idempotencyKey: key
            }
        }, signal());
        assert.deepStrictEqual(outcome, { status: "completed", result: { records: stored.slice(0, 3) } });
    });

    it("completes empty input and rejects invalid ranges", async () => {
        const operation = { queryRangeTileData: async () => { throw new Error("unexpected query"); } };
        const task = new QueryRangeTask<TestRecord>(config, operation, undefined, resolver);
        const input: IQueryRangeInput = { ranges: [], maxMvccVersion: 1n, idempotencyKey: key };
        const outcome = await new TaskFlowExecutionEngine().execute(task, { type: "input", input }, signal());
        assert.deepStrictEqual(outcome, { status: "completed", result: { records: [] } });
        for (const range of [
            { start: [-1n, 0n], end: [-1n, 1n] },
            { start: [1n, -1n], end: [1n, 1n] },
            { start: [1n, 2n], end: [1n, 1n] },
            { start: [0n], end: [1n] },
            { start: [0n, 0n], end: [1n] },
            { start: [0n, 0n, 0n], end: [1n, 1n, 1n] }
        ]) {
            await assert.rejects(task.initialize({ ...input, ranges: [range] }), RangeError);
        }
    });

    it("resumes a serialized shard plan after tile sizes change", async () => {
        const calls: string[] = [];
        const pending = new Map<string, (records: TestRecord[]) => void>();
        const record3 = (x: bigint, y: bigint, z: bigint): TestRecord => ({
            ...record(x, y), coordinates: [x, y, z]
        });
        const task = new QueryRangeTask<TestRecord>({ ...config, tileSizes: [10n, 100n, 5n] }, {
            queryRangeTileData(shard, _tiles, version, queryKey) {
                calls.push(shard);
                assert.strictEqual(version, 321n);
                assert.deepStrictEqual(queryKey, key);
                return new Promise<TestRecord[]>(resolve => pending.set(shard, resolve));
            }
        }, undefined, resolver);
        const initial = await task.initialize({ ranges: [], maxMvccVersion: 321n, idempotencyKey: key });
        const state = {
            ...initial,
            currentStep: 1,
            pendingQueries: [
                ["shard-a", [["tile-a", [{ start: [1n, 0n, 0n], end: [1n, 99n, 4n] }]]]],
                ["shard-b", [["tile-b", [{ start: [2n, 200n, 5n], end: [2n, 299n, 9n] }]]]]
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
        pending.get("shard-a")!([record3(1n, 50n, 0n)]);
        const suspended = await running;
        assert.strictEqual(suspended.status, "suspended");
        if (suspended.status !== "suspended") throw new Error("Expected suspended outcome");
        assert.deepStrictEqual(suspended.checkpoint.state.pendingQueries.map(([shard]) => shard), ["shard-b"]);
        assert.deepStrictEqual(state.records, []);
        pending.get("shard-b")!([record3(2n, 200n, 5n)]);
        const checkpoint = deserializeBigInt<typeof suspended.checkpoint>(serializeBigInt(suspended.checkpoint));
        const resumeTask = new QueryRangeTask<TestRecord>({ ...config, tileSizes: [20n, 100n, 5n] }, {
            queryRangeTileData: async (shard, tiles, version, queryKey) => {
                calls.push(shard);
                assert.strictEqual(version, 321n);
                assert.deepStrictEqual(queryKey, key);
                assert.deepStrictEqual(tiles.get("tile-b"), [{ start: [2n, 200n, 5n], end: [2n, 299n, 9n] }]);
                return [record3(2n, 200n, 5n)];
            }
        }, undefined, resolver);
        const outcome = await engine.execute(resumeTask, { type: "checkpoint", checkpoint }, signal());
        assert.deepStrictEqual(calls, ["shard-a", "shard-b", "shard-b"]);
        assert.deepStrictEqual(outcome, {
            status: "completed", result: { records: [record3(1n, 50n, 0n), record3(2n, 200n, 5n)] }
        });
        if (outcome.status !== "completed") throw new Error("Expected completed outcome");
        assert.strictEqual(outcome.result.records[0].details.sequence, 50n);
    });

    it("propagates query errors", async () => {
        const error = new Error("query failed");
        const task = new QueryRangeTask<TestRecord>(config, {
            queryRangeTileData: async () => { throw error; }
        }, undefined, resolver);
        await assert.rejects(new TaskFlowExecutionEngine().execute(task, {
            type: "input",
            input: {
                ranges: [{ start: [1n, 0n], end: [1n, 1n] }],
                maxMvccVersion: 1n,
                idempotencyKey: key
            }
        }, signal()), error);
    });

    it("rejects checkpoints with a different version", async () => {
        const task = new QueryRangeTask<TestRecord>(config, {
            queryRangeTileData: async () => []
        }, undefined, resolver);
        const state = await task.initialize({ ranges: [], maxMvccVersion: 1n, idempotencyKey: key });
        await assert.rejects(new TaskFlowExecutionEngine().execute(task, {
            type: "checkpoint", checkpoint: { taskType: task.type, taskVersion: task.version + 1, state }
        }, signal()), /Incompatible checkpoint/);
    });
});
