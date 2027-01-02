import { bucketFindBigInt, HRW } from "../../index.js";
import {
    TaskFlowExecutionEngine,
    type TCheckpointExecutionRequest,
    type TCompletedExecutionOutcome,
    type TInputExecutionRequest,
    type TSuspendedExecutionOutcome
} from "../../task-flow/index.js";
import {
    QueryRangeTask,
    type IConfig,
    type IQueryRangeInput,
    type IQueryRangeOutput,
    type IQueryRangeSerializedState,
    type ISample,
    type ITileOperations,
    type ITileResolver
} from "../index.js";

const config: IConfig = {
    logicalTilePrefix: "tenant-1",
    tileTagSizeCount: 10n,
    tileTimeSizeInMilliseconds: 60_000n,
    shardNameWeightMap: new Map([["shard-a", 1], ["shard-b", 1]])
};

const resolver: ITileResolver = {
    resolveTileName(prefix, tagId, time, tagBucketSize, timeBucketSize) {
        return `${prefix}:${bucketFindBigInt(tagId, tagBucketSize)}:${bucketFindBigInt(time, timeBucketSize)}`;
    }
};

type VersionedSample = { sample: ISample; version: bigint };
const stored = new Map<string, Map<string, VersionedSample[]>>();
for (const entry of [
    { sample: { tagId: 1n, time: 60_000n, value: 21.5, meta: [10, 20] }, version: 1n },
    { sample: { tagId: 1n, time: 120_000n, value: 22, meta: [30] }, version: 2n },
    { sample: { tagId: 2n, time: 61_000n, value: 19.8, meta: [] }, version: 3n }
]) {
    const tile = resolver.resolveTileName(
        config.logicalTilePrefix, entry.sample.tagId, entry.sample.time,
        config.tileTagSizeCount, config.tileTimeSizeInMilliseconds
    );
    const shard = HRW(tile, config.shardNameWeightMap);
    const tiles = stored.get(shard) ?? new Map<string, VersionedSample[]>();
    const samples = tiles.get(tile) ?? [];
    samples.push(entry);
    tiles.set(tile, samples);
    stored.set(shard, tiles);
}

const operations: Pick<ITileOperations, "queryRangeTileData"> = {
    async queryRangeTileData(shard, tiles, maxMvccVersion) {
        const results: ISample[] = [];
        for (const [tile, ranges] of tiles) {
            for (const entry of stored.get(shard)?.get(tile) ?? []) {
                if (entry.version <= maxMvccVersion && ranges.some(range =>
                    entry.sample.tagId === range.tagId &&
                    entry.sample.time >= range.startTime && entry.sample.time <= range.endTime
                )) {
                    results.push(entry.sample);
                }
            }
        }
        return results;
    }
};

async function main(): Promise<void> {
    const queryTaskKey = "queryRange";
    const task = new QueryRangeTask(config, resolver, operations);
    const engine = new TaskFlowExecutionEngine<{ queryRange: QueryRangeTask }>();
    engine.register(queryTaskKey, task);

    let outcome: TSuspendedExecutionOutcome<IQueryRangeSerializedState> | TCompletedExecutionOutcome<IQueryRangeOutput> | undefined;
    let continuationCounter = 0;
    do {
        const request: TInputExecutionRequest<IQueryRangeInput> | TCheckpointExecutionRequest<IQueryRangeSerializedState> =
            outcome?.status === "suspended"
                ? { type: "checkpoint", checkpoint: outcome.checkpoint }
                : {
                    type: "input",
                    input: {
                        ranges: [{ tagId: 1n, startTime: 60_000n, endTime: 120_000n }],
                        maxMvccVersion: 2n,
                        idempotencyKey: { producer: "example-reader", counter: 1 }
                    }
                };
        const abortSignal = AbortSignal.timeout(100);
        console.log(`Function(${continuationCounter}) parameter:`);
        console.dir(request, { depth: null });
        outcome = await engine.registeredExecute(queryTaskKey, request, abortSignal);
        continuationCounter++;
    } while (outcome.status === "suspended");

    if (!outcome.result) throw new Error("Query completed without a result");
    console.table(outcome.result.samples);
}

main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
});
