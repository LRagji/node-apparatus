import assert from "node:assert";
import { describe, it } from "node:test";
import {
    HRW,
    IngesterTask,
    TaskFlowExecutionEngine,
    deserializeBigInt,
    serializeBigInt,
    type IConfig,
    type IIdempotencyKey,
    type ISample,
    type IIngesterSerializedState,
    type ITileResolver,
    type ITileOperations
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

const idempotencyKey: IIdempotencyKey = { producer: "test-producer", counter: 1 };

function sample(tagId: bigint, time: bigint, value: number): ISample {
    return { tagId, time, value, meta: [value] };
}

describe("IngesterTask", () => {
    it("completes empty input without calling the resolver or upsert", async () => {
        const task = new IngesterTask(config, {
            resolveTileName: () => { throw new Error("unexpected resolver call"); }
        }, {
            upsertTileData: async () => { throw new Error("unexpected upsert"); }
        });
        const outcome = await new TaskFlowExecutionEngine().execute(
            task, { type: "input", input: { samples: [], idempotencyKey } },
            new AbortController().signal
        );
        assert.deepStrictEqual(outcome, { status: "completed", result: { failedSamples: [] } });
    });

    it("groups samples by tile, routes all tiles, and reports failed samples", async () => {
        const samples = [sample(1n, 10n, 1), sample(2n, 20n, 2), sample(11n, 120n, 3)];
        const calls: Array<{
            shard: string;
            tiles: ReadonlyMap<string, ISample[]>;
            version: bigint;
            key: IIdempotencyKey;
        }> = [];
        const upsert: Pick<ITileOperations, "upsertTileData"> = {
            async upsertTileData(shard, tiles, version, key) {
                calls.push({ shard, tiles, version, key });
                return tiles.get("tile-1-1") ?? [];
            }
        };
        const task = new IngesterTask(config, resolver, upsert);
        const state = await task.initialize({ samples, idempotencyKey });
        assert.deepStrictEqual(state.idempotencyKey, idempotencyKey);
        const context = { signal: new AbortController().signal };
        const mapped = await task.step(state, context);

        assert.strictEqual(mapped.done, false);
        assert.deepStrictEqual(mapped.state.tileToSampleIndexMap, [
            ["tile-0-0", [0, 1]], ["tile-1-1", [2]]
        ]);
        assert.deepStrictEqual(state.tileToSampleIndexMap, []);
        const result = await task.step(mapped.state, context);

        assert.strictEqual(result.done, true);
        assert.deepStrictEqual(result.result, { failedSamples: [samples[2]] });
        assert.deepStrictEqual(mapped.state.failedSamples, []);
        assert.deepStrictEqual(result.state.tileToSampleIndexMap, []);
        assert.deepStrictEqual(result.state.shardToTileMap, []);
        assert.strictEqual(calls.length, mapped.state.shardToTileMap.length);
        const received = new Map<string, ISample[]>();
        for (const call of calls) {
            assert.strictEqual(call.version, state.mvccVersion);
            assert.deepStrictEqual(call.key, idempotencyKey);
            for (const [tile, tileSamples] of call.tiles) {
                assert.strictEqual(call.shard, HRW(tile, config.shardNameWeightMap));
                assert.strictEqual(received.has(tile), false);
                received.set(tile, tileSamples);
            }
        }
        assert.deepStrictEqual(received.get("tile-0-0"), samples.slice(0, 2));
        assert.deepStrictEqual(received.get("tile-1-1"), samples.slice(2));
        assert.strictEqual(received.size, 2);
    });

    it("checkpoints completed shards on abort and retries only pending shards", async () => {
        const samples = [sample(1n, 10n, 1), sample(11n, 120n, 2)];
        const calls: string[] = [];
        const keys: IIdempotencyKey[] = [];
        let finishA: (result: ISample[]) => void;
        let finishB: (result: ISample[]) => void;
        let retry = false;
        const upsert: Pick<ITileOperations, "upsertTileData"> = {
            upsertTileData(shard, _tiles, _version, key) {
                calls.push(shard);
                keys.push(key);
                if (retry) {
                    return Promise.resolve([samples[1]]);
                }
                return new Promise(resolve => {
                    if (shard === "shard-a") finishA = resolve;
                    else finishB = resolve;
                });
            }
        };
        const task = new IngesterTask(config, resolver, upsert);
        const state: IIngesterSerializedState = {
            mvccVersion: 123n,
            samples,
            tileToSampleIndexMap: [["tile-a", [0]], ["tile-b", [1]]],
            shardToTileMap: [["shard-a", ["tile-a"]], ["shard-b", ["tile-b"]]],
            currentStep: 1,
            failedSamples: [],
            idempotencyKey
        };
        const engine = new TaskFlowExecutionEngine();
        const controller = new AbortController();
        const running = engine.execute(task, {
            type: "checkpoint",
            checkpoint: { taskType: task.type, taskVersion: task.version, state }
        }, controller.signal);
        await Promise.resolve();
        assert.deepStrictEqual(calls, ["shard-a", "shard-b"]);
        controller.abort();
        finishA([samples[0]]);
        const suspended = await running;
        assert.strictEqual(suspended.status, "suspended");
        if (suspended.status !== "suspended") throw new Error("Expected suspended outcome");
        assert.deepStrictEqual(suspended.checkpoint.state.shardToTileMap, [["shard-b", ["tile-b"]]]);
        assert.deepStrictEqual(suspended.checkpoint.state.tileToSampleIndexMap, [["tile-b", [1]]]);
        assert.deepStrictEqual(suspended.checkpoint.state.failedSamples, [samples[0]]);
        assert.deepStrictEqual(suspended.checkpoint.state.idempotencyKey, idempotencyKey);
        assert.deepStrictEqual(state.failedSamples, []);
        assert.deepStrictEqual(state.shardToTileMap, [["shard-a", ["tile-a"]], ["shard-b", ["tile-b"]]]);

        finishB([]);
        retry = true;
        const restoredCheckpoint = deserializeBigInt<typeof suspended.checkpoint>(serializeBigInt(suspended.checkpoint));
        const completed = await engine.execute(task, {
            type: "checkpoint", checkpoint: restoredCheckpoint
        }, new AbortController().signal);
        assert.deepStrictEqual(calls, ["shard-a", "shard-b", "shard-b"]);
        assert.deepStrictEqual(keys, [idempotencyKey, idempotencyKey, idempotencyKey]);
        assert.deepStrictEqual(completed, {
            status: "completed", result: { failedSamples: samples }
        });
    });

    it("collects out-of-order shard results without losing failures", async () => {
        const samples = [sample(1n, 10n, 1), sample(11n, 120n, 2)];
        const pending = new Map<string, () => void>();
        const task = new IngesterTask(config, resolver, {
            upsertTileData(shard, tiles) {
                return new Promise(resolve => {
                    pending.set(shard, () => resolve([...tiles.values()].flat()));
                });
            }
        });
        const state: IIngesterSerializedState = {
            mvccVersion: 123n,
            samples,
            tileToSampleIndexMap: [["tile-a", [0]], ["tile-b", [1]]],
            shardToTileMap: [["shard-a", ["tile-a"]], ["shard-b", ["tile-b"]]],
            currentStep: 1,
            failedSamples: [],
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
        assert.deepStrictEqual(result.result, { failedSamples: [samples[1], samples[0]] });
        assert.deepStrictEqual(state.failedSamples, []);
    });

    it("propagates upsert failures", async () => {
        const error = new Error("upsert failed");
        const task = new IngesterTask(config, resolver, {
            upsertTileData: async () => { throw error; }
        });
        await assert.rejects(new TaskFlowExecutionEngine().execute(task, {
            type: "input",
            input: { samples: [sample(1n, 10n, 1)], idempotencyKey }
        }, new AbortController().signal), error);
    });

    it("propagates synchronous upsert errors while observing other shard rejections", async () => {
        const error = new Error("synchronous upsert failure");
        const calls: string[] = [];
        const task = new IngesterTask(config, resolver, {
            upsertTileData(shard) {
                calls.push(shard);
                if (shard === "shard-a") throw error;
                return Promise.reject(new Error("other shard failed"));
            }
        });
        const state: IIngesterSerializedState = {
            mvccVersion: 123n,
            samples: [sample(1n, 10n, 1), sample(11n, 120n, 2)],
            tileToSampleIndexMap: [["tile-a", [0]], ["tile-b", [1]]],
            shardToTileMap: [["shard-a", ["tile-a"]], ["shard-b", ["tile-b"]]],
            currentStep: 1,
            failedSamples: [],
            idempotencyKey
        };
        await assert.rejects(task.step(state, { signal: new AbortController().signal }), error);
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.deepStrictEqual(calls, ["shard-a", "shard-b"]);
    });

    it("completes a checkpoint with no pending shards", async () => {
        const task = new IngesterTask(config, resolver, {
            upsertTileData: async () => { throw new Error("unexpected upsert"); }
        });
        const state = { ...await task.initialize({ samples: [], idempotencyKey }), currentStep: 1 };
        const result = await task.step(state, { signal: new AbortController().signal });
        assert.strictEqual(result.done, true);
        assert.deepStrictEqual(result.result, { failedSamples: [] });
    });

    it("snapshots the input key and rejects checkpoints with a different version", async () => {
        const task = new IngesterTask(config, resolver, {
            upsertTileData: async () => []
        });
        const key = { producer: "producer", counter: 1 };
        const state = await task.initialize({ samples: [], idempotencyKey: key });
        key.counter = 2;
        assert.deepStrictEqual(state.idempotencyKey, { producer: "producer", counter: 1 });
        await assert.rejects(new TaskFlowExecutionEngine().execute(task, {
            type: "checkpoint",
            checkpoint: { taskType: task.type, taskVersion: task.version + 1, state }
        }, new AbortController().signal), /Incompatible checkpoint/);
    });
});
