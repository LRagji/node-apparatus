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
    type ITileRecord,
    type ITileOperations,
    type ITileResolver
} from "../index.js";

const config: IConfig = {
    logicalTilePrefix: "tenant-1",
    tileSizeX: 10n,
    tileSizeY: 60_000n,
    shardNameWeightMap: new Map([["shard-a", 1], ["shard-b", 1]])
};

const resolver: ITileResolver = {
    resolveTileName(prefix, dimensionX, dimensionY, xBucketSize, yBucketSize) {
        return `${prefix}:${bucketFindBigInt(dimensionX, xBucketSize)}:${bucketFindBigInt(dimensionY, yBucketSize)}`;
    }
};

interface ExampleRecord extends ITileRecord {
    label: string;
}

type VersionedRecord = { record: ExampleRecord; version: bigint };
const stored = new Map<string, Map<string, VersionedRecord[]>>();
for (const entry of [
    { record: { dimensionX: 1n, dimensionY: 60_000n, label: "first" }, version: 1n },
    { record: { dimensionX: 1n, dimensionY: 120_000n, label: "second" }, version: 2n },
    { record: { dimensionX: 2n, dimensionY: 61_000n, label: "third" }, version: 3n }
]) {
    const tile = resolver.resolveTileName(
        config.logicalTilePrefix, entry.record.dimensionX, entry.record.dimensionY,
        config.tileSizeX, config.tileSizeY
    );
    const shard = HRW(tile, config.shardNameWeightMap);
    const tiles = stored.get(shard) ?? new Map<string, VersionedRecord[]>();
    const records = tiles.get(tile) ?? [];
    records.push(entry);
    tiles.set(tile, records);
    stored.set(shard, tiles);
}

const operations: Pick<ITileOperations<ExampleRecord>, "queryRangeTileData"> = {
    async queryRangeTileData(shard, tiles, maxMvccVersion) {
        const results: ExampleRecord[] = [];
        for (const [tile, ranges] of tiles) {
            for (const entry of stored.get(shard)?.get(tile) ?? []) {
                if (entry.version <= maxMvccVersion && ranges.some(range =>
                    entry.record.dimensionX === range.dimensionX &&
                    entry.record.dimensionY >= range.startY && entry.record.dimensionY <= range.endY
                )) {
                    results.push(entry.record);
                }
            }
        }
        return results;
    }
};

async function main(): Promise<void> {
    const queryTaskKey = "queryRange";
    const task = new QueryRangeTask<ExampleRecord>(config, resolver, operations);
    const engine = new TaskFlowExecutionEngine<{ queryRange: QueryRangeTask<ExampleRecord> }>();
    engine.register(queryTaskKey, task);

    let outcome: TSuspendedExecutionOutcome<IQueryRangeSerializedState<ExampleRecord>> | TCompletedExecutionOutcome<IQueryRangeOutput<ExampleRecord>> | undefined;
    let continuationCounter = 0;
    do {
        const request: TInputExecutionRequest<IQueryRangeInput> | TCheckpointExecutionRequest<IQueryRangeSerializedState<ExampleRecord>> =
            outcome?.status === "suspended"
                ? { type: "checkpoint", checkpoint: outcome.checkpoint }
                : {
                    type: "input",
                    input: {
                        ranges: [{ dimensionX: 1n, startY: 60_000n, endY: 120_000n }],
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
    console.table(outcome.result.records);
}

main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
});
