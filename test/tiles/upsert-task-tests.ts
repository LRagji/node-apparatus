import assert from "node:assert";
import { describe, it } from "node:test";
import {
    HRW,
    deriveConfig,
    UpsertTask,
    QueryRangeTask,
    TaskFlowExecutionEngine,
    deserializeBigInt,
    serializeBigInt,
    type IConfig,
    type IIdempotencyKey,
    type ITileRecord,
    type IUpsertSerializedState,
    type ITileResolver,
    type ITileOperations
} from "../../src/index.js";

const config: IConfig = {
    tileSizes: [10n, 100n],
    shardNameWeightMap: new Map([["shard-a", 1], ["shard-b", 1]])
};
const prefix = deriveConfig(config).logicalTilePrefix;

const resolver: ITileResolver = {
    resolveTileName: (prefix, coordinates, sizes) => `${prefix}-${coordinates.map((value, index) => value / sizes[index]).join("-")}`
};

const idempotencyKey: IIdempotencyKey = { producer: "test-producer", counter: 1 };

interface TestRecord extends ITileRecord {
    value: number;
    details: { label: string; readings: number[] };
}

function record(dimensionX: bigint, dimensionY: bigint, value: number): TestRecord {
    return { coordinates: [dimensionX, dimensionY], value, details: { label: `record-${value}`, readings: [value] } };
}

describe("UpsertTask", () => {
    it("rejects empty or non-positive tile sizes during configuration derivation", () => {
        for (const tileSizes of [[], [10n, 0n], [10n, -1n]]) {
            assert.throws(() => deriveConfig({ ...config, tileSizes }), RangeError);
        }
    });

    it("rejects empty shards and non-positive or non-finite shard weights", () => {
        assert.throws(() => deriveConfig({ ...config, shardNameWeightMap: new Map() }), /At least one shard/);
        for (const weight of [0, -1, NaN, Infinity, -Infinity]) {
            assert.throws(() => deriveConfig({
                ...config, shardNameWeightMap: new Map([["valid", 1], ["invalid", weight]])
            }), /Shard "invalid" must have a positive finite weight/);
        }
        assert.doesNotThrow(() => deriveConfig({
            ...config, shardNameWeightMap: new Map([["fractional", 0.5], ["small", Number.MIN_VALUE]])
        }));
    });

    it("rejects invalid configurations when constructing either task", () => {
        assert.throws(() => new UpsertTask({ ...config, tileSizes: [0n] }, {
            upsertTileData: async () => []
        }, undefined, resolver), RangeError);
        assert.throws(() => new QueryRangeTask({ ...config, shardNameWeightMap: new Map([["bad", 0]]) }, {
            queryRangeTileData: async () => []
        }, undefined, resolver), RangeError);
    });

    it("retains configuration fields in the derived config and snapshots tile sizes", () => {
        const tileSizes = [10n, 100n];
        const derived = deriveConfig({ ...config, tileSizes });
        const base: IConfig = derived;
        tileSizes[0] = 20n;
        assert.deepStrictEqual(base.tileSizes, [10n, 100n]);
        assert.strictEqual(base.shardNameWeightMap, config.shardNameWeightMap);
        assert.strictEqual(derived.logicalTilePrefix, prefix);
    });

    it("derives stable namespaces from ordered tile sizes only", () => {
        assert.strictEqual(prefix, "c38ba0f6d88fa9971ec7be19833096b27d94eb5e54293c7433e7b5ad12b3dca9");
        assert.strictEqual(deriveConfig({
            tileSizes: [10n, 100n], shardNameWeightMap: new Map([["another-shard", 2]])
        }).logicalTilePrefix, prefix);
        for (const tileSizes of [[100n, 10n], [10n, 101n], [10n, 100n, 1n]]) {
            assert.notStrictEqual(deriveConfig({ ...config, tileSizes }).logicalTilePrefix, prefix);
        }
        assert.notStrictEqual(
            deriveConfig({ ...config, tileSizes: [1n, 23n] }).logicalTilePrefix,
            deriveConfig({ ...config, tileSizes: [12n, 3n] }).logicalTilePrefix
        );
    });

    it("keeps its namespace and routing stable if the caller mutates tile sizes", async () => {
        const tileSizes = [10n, 100n];
        const task = new UpsertTask<TestRecord>({ ...config, tileSizes }, {
            upsertTileData: async () => []
        }, undefined, resolver);
        tileSizes[0] = 20n;
        const state = await task.initialize({ records: [record(15n, 0n, 1)], idempotencyKey });
        const mapped = await task.step(state, { signal: new AbortController().signal });
        assert.deepStrictEqual(mapped.state.tileToRecordIndexMap, [[`${prefix}-1-0`, [0]]]);
    });

    it("completes empty input without calling the resolver or upsert", async () => {
        const task = new UpsertTask<TestRecord>(config, {
            upsertTileData: async () => { throw new Error("unexpected upsert"); }
        }, undefined, {
            resolveTileName: () => { throw new Error("unexpected resolver call"); }
        });
        const outcome = await new TaskFlowExecutionEngine().execute(
            task, { type: "input", input: { records: [], idempotencyKey } },
            new AbortController().signal
        );
        assert.deepStrictEqual(outcome, { status: "completed", result: { failedRecords: [] } });
    });

    it("groups records by tile, routes all tiles, and reports failed records", async () => {
        const records = [record(1n, 10n, 1), record(2n, 20n, 2), record(11n, 120n, 3)];
        const calls: Array<{
            shard: string;
            tiles: ReadonlyMap<string, TestRecord[]>;
            version: bigint;
            key: IIdempotencyKey;
        }> = [];
        const upsert: Pick<ITileOperations<TestRecord>, "upsertTileData"> = {
            async upsertTileData(shard, tiles, version, key) {
                calls.push({ shard, tiles, version, key });
                return tiles.get(`${prefix}-1-1`) ?? [];
            }
        };
        const task = new UpsertTask<TestRecord>(config, upsert, undefined, resolver);
        const state = await task.initialize({ records, idempotencyKey });
        assert.deepStrictEqual(state.idempotencyKey, idempotencyKey);
        const context = { signal: new AbortController().signal };
        const mapped = await task.step(state, context);

        assert.strictEqual(mapped.done, false);
        assert.deepStrictEqual(mapped.state.tileToRecordIndexMap, [
            [`${prefix}-0-0`, [0, 1]], [`${prefix}-1-1`, [2]]
        ]);
        assert.deepStrictEqual(state.tileToRecordIndexMap, []);
        const result = await task.step(mapped.state, context);

        assert.strictEqual(result.done, true);
        assert.deepStrictEqual(result.result, { failedRecords: [records[2]] });
        assert.strictEqual(result.result.failedRecords[0].details.label, "record-3");
        assert.deepStrictEqual(mapped.state.failedRecords, []);
        assert.deepStrictEqual(result.state.tileToRecordIndexMap, []);
        assert.deepStrictEqual(result.state.shardToTileMap, []);
        assert.strictEqual(calls.length, mapped.state.shardToTileMap.length);
        const received = new Map<string, TestRecord[]>();
        for (const call of calls) {
            assert.strictEqual(call.version, state.mvccVersion);
            assert.deepStrictEqual(call.key, idempotencyKey);
            for (const [tile, tileRecords] of call.tiles) {
                assert.strictEqual(call.shard, HRW(tile, config.shardNameWeightMap));
                assert.strictEqual(received.has(tile), false);
                received.set(tile, tileRecords);
            }
        }
        assert.deepStrictEqual(received.get(`${prefix}-0-0`), records.slice(0, 2));
        assert.deepStrictEqual(received.get(`${prefix}-1-1`), records.slice(2));
        assert.strictEqual(received.size, 2);
    });

    it("routes records using all configured dimensions", async () => {
        const threeDimensionalConfig: IConfig = { ...config, tileSizes: [10n, 100n, 5n] };
        const prefix = deriveConfig(threeDimensionalConfig).logicalTilePrefix;
        const records: TestRecord[] = [
            { ...record(1n, 10n, 1), coordinates: [1n, 10n, 4n] },
            { ...record(1n, 10n, 2), coordinates: [1n, 10n, 5n] }
        ];
        const received = new Map<string, TestRecord[]>();
        const task = new UpsertTask<TestRecord>(threeDimensionalConfig, {
            async upsertTileData(shard, tiles) {
                for (const [tile, tileRecords] of tiles) {
                    assert.strictEqual(shard, HRW(tile, threeDimensionalConfig.shardNameWeightMap));
                    received.set(tile, tileRecords);
                }
                return [];
            }
        }, undefined, resolver);
        const outcome = await new TaskFlowExecutionEngine().execute(task, {
            type: "input", input: { records, idempotencyKey }
        }, new AbortController().signal);
        assert.deepStrictEqual(outcome, { status: "completed", result: { failedRecords: [] } });
        assert.deepStrictEqual(received.get(`${prefix}-0-0-0`), [records[0]]);
        assert.deepStrictEqual(received.get(`${prefix}-0-0-1`), [records[1]]);
        assert.strictEqual(received.size, 2);
    });

    it("rejects records with invalid coordinates or dimension counts", async () => {
        const task = new UpsertTask<TestRecord>(config, { upsertTileData: async () => [] }, undefined, resolver);
        for (const coordinates of [[], [1n], [1n, 2n, 3n], [1n, -1n]]) {
            await assert.rejects(task.initialize({
                records: [{ ...record(1n, 2n, 1), coordinates }], idempotencyKey
            }), RangeError);
        }
    });

    it("resumes a saved shard plan after tile sizes change", async () => {
        const records: TestRecord[] = [
            { ...record(1n, 10n, 1), coordinates: [1n, 10n, 2n] },
            { ...record(11n, 120n, 2), coordinates: [11n, 120n, 3n] }
        ];
        const calls: string[] = [];
        const keys: IIdempotencyKey[] = [];
        let finishA: (result: TestRecord[]) => void;
        let finishB: (result: TestRecord[]) => void;
        let retry = false;
        const upsert: Pick<ITileOperations<TestRecord>, "upsertTileData"> = {
            upsertTileData(shard, tiles, _version, key) {
                calls.push(shard);
                keys.push(key);
                if (retry) {
                    const retriedRecords = [...tiles.values()].flat();
                    assert.deepStrictEqual(retriedRecords, [records[1]]);
                    return Promise.resolve(retriedRecords);
                }
                return new Promise(resolve => {
                    if (shard === "shard-a") finishA = resolve;
                    else finishB = resolve;
                });
            }
        };
        const task = new UpsertTask<TestRecord>({ ...config, tileSizes: [10n, 100n, 5n] }, upsert, undefined, resolver);
        const state: IUpsertSerializedState<TestRecord> = {
            mvccVersion: 123n,
            records,
            tileToRecordIndexMap: [["tile-a", [0]], ["tile-b", [1]]],
            shardToTileMap: [["shard-a", ["tile-a"]], ["shard-b", ["tile-b"]]],
            currentStep: 1,
            failedRecords: [],
            idempotencyKey
        };
        const engine = new TaskFlowExecutionEngine();
        const controller = new AbortController();
        const running = engine.execute(task, {
            type: "checkpoint",
            checkpoint: { taskType: "UpsertTask", taskVersion: task.version, state }
        }, controller.signal);
        await Promise.resolve();
        assert.deepStrictEqual(calls, ["shard-a", "shard-b"]);
        controller.abort();
        finishA([records[0]]);
        const suspended = await running;
        assert.strictEqual(suspended.status, "suspended");
        if (suspended.status !== "suspended") throw new Error("Expected suspended outcome");
        assert.deepStrictEqual(suspended.checkpoint.state.shardToTileMap, [["shard-b", ["tile-b"]]]);
        assert.deepStrictEqual(suspended.checkpoint.state.tileToRecordIndexMap, [["tile-b", [1]]]);
        assert.deepStrictEqual(suspended.checkpoint.state.failedRecords, [records[0]]);
        assert.deepStrictEqual(suspended.checkpoint.state.idempotencyKey, idempotencyKey);
        assert.deepStrictEqual(state.failedRecords, []);
        assert.deepStrictEqual(state.shardToTileMap, [["shard-a", ["tile-a"]], ["shard-b", ["tile-b"]]]);

        finishB([]);
        retry = true;
        const restoredCheckpoint = deserializeBigInt<typeof suspended.checkpoint>(serializeBigInt(suspended.checkpoint));
        const resumeTask = new UpsertTask<TestRecord>({ ...config, tileSizes: [20n, 100n, 5n] }, upsert, undefined, resolver);
        const completed = await engine.execute(resumeTask, {
            type: "checkpoint", checkpoint: restoredCheckpoint
        }, new AbortController().signal);
        assert.deepStrictEqual(calls, ["shard-a", "shard-b", "shard-b"]);
        assert.deepStrictEqual(keys, [idempotencyKey, idempotencyKey, idempotencyKey]);
        assert.deepStrictEqual(completed, {
            status: "completed", result: { failedRecords: records }
        });
    });

    it("collects out-of-order shard results without losing failures", async () => {
        const records = [record(1n, 10n, 1), record(11n, 120n, 2)];
        const pending = new Map<string, () => void>();
        const task = new UpsertTask<TestRecord>(config, {
            upsertTileData(shard, tiles) {
                return new Promise(resolve => {
                    pending.set(shard, () => resolve([...tiles.values()].flat()));
                });
            }
        }, undefined, resolver);
        const state: IUpsertSerializedState<TestRecord> = {
            mvccVersion: 123n,
            records,
            tileToRecordIndexMap: [["tile-a", [0]], ["tile-b", [1]]],
            shardToTileMap: [["shard-a", ["tile-a"]], ["shard-b", ["tile-b"]]],
            currentStep: 1,
            failedRecords: [],
            idempotencyKey
        };
        const running = task.step(state, { signal: new AbortController().signal });
        await Promise.resolve();
        assert.strictEqual(pending.size, 2);
        pending.get("shard-b")!();
        await new Promise<void>(resolve => setImmediate(resolve));
        pending.get("shard-a")!();
        const result = await running;
        assert.strictEqual(result.done, true);
        assert.deepStrictEqual(result.result, { failedRecords: [records[1], records[0]] });
        assert.deepStrictEqual(state.failedRecords, []);
    });

    it("propagates upsert failures", async () => {
        const error = new Error("upsert failed");
        const task = new UpsertTask<TestRecord>(config, {
            upsertTileData: async () => { throw error; }
        }, undefined, resolver);
        await assert.rejects(new TaskFlowExecutionEngine().execute(task, {
            type: "input",
            input: { records: [record(1n, 10n, 1)], idempotencyKey }
        }, new AbortController().signal), error);
    });

    it("propagates synchronous upsert errors while observing other shard rejections", async () => {
        const error = new Error("synchronous upsert failure");
        const calls: string[] = [];
        const task = new UpsertTask<TestRecord>(config, {
            upsertTileData(shard) {
                calls.push(shard);
                if (shard === "shard-a") throw error;
                return Promise.reject(new Error("other shard failed"));
            }
        }, undefined, resolver);
        const state: IUpsertSerializedState<TestRecord> = {
            mvccVersion: 123n,
            records: [record(1n, 10n, 1), record(11n, 120n, 2)],
            tileToRecordIndexMap: [["tile-a", [0]], ["tile-b", [1]]],
            shardToTileMap: [["shard-a", ["tile-a"]], ["shard-b", ["tile-b"]]],
            currentStep: 1,
            failedRecords: [],
            idempotencyKey
        };
        await assert.rejects(task.step(state, { signal: new AbortController().signal }), error);
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.deepStrictEqual(calls, ["shard-a", "shard-b"]);
    });

    it("completes a checkpoint with no pending shards", async () => {
        const task = new UpsertTask<TestRecord>(config, {
            upsertTileData: async () => { throw new Error("unexpected upsert"); }
        }, undefined, resolver);
        const state = { ...await task.initialize({ records: [], idempotencyKey }), currentStep: 1 };
        const result = await task.step(state, { signal: new AbortController().signal });
        assert.strictEqual(result.done, true);
        assert.deepStrictEqual(result.result, { failedRecords: [] });
    });

    it("snapshots the input key and rejects checkpoints with a different version", async () => {
        const task = new UpsertTask<TestRecord>(config, {
            upsertTileData: async () => []
        }, undefined, resolver);
        const key = { producer: "producer", counter: 1 };
        const state = await task.initialize({ records: [], idempotencyKey: key });
        key.counter = 2;
        assert.deepStrictEqual(state.idempotencyKey, { producer: "producer", counter: 1 });
        await assert.rejects(new TaskFlowExecutionEngine().execute(task, {
            type: "checkpoint",
            checkpoint: { taskType: task.type, taskVersion: task.version + 1, state }
        }, new AbortController().signal), /Incompatible checkpoint/);
    });
});
