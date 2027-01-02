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
    deriveConfig,
    type IConfig,
    type IQueryRangeInput,
    type IQueryRangeOutput,
    type IQueryRangeSerializedState,
    type ITileRecord,
    type ITileOperations,
    type ITileResolver
} from "../index.js";

const config: IConfig = {
    tileSizes: [10n, 60_000n, 5n],
    shardNameWeightMap: new Map([["shard-a", 1], ["shard-b", 1]])
};

const resolver: ITileResolver = {
    resolveTileName(prefix, coordinates, tileSizes) {
        return `tenant-1:${prefix}:${coordinates.map((coordinate, index) => bucketFindBigInt(coordinate, tileSizes[index])).join(":")}`;
    }
};

interface ExampleRecord extends ITileRecord {
    label: string;
}

type VersionedRecord = { record: ExampleRecord; version: bigint };
const stored = new Map<string, Map<string, VersionedRecord[]>>();
const { logicalTilePrefix } = deriveConfig(config);
for (const entry of [
    { record: { coordinates: [1n, 60_000n, 1n], label: "first" }, version: 1n },
    { record: { coordinates: [1n, 120_000n, 2n], label: "second" }, version: 2n },
    { record: { coordinates: [2n, 61_000n, 3n], label: "third" }, version: 3n }
]) {
    const tile = resolver.resolveTileName(
        logicalTilePrefix, entry.record.coordinates, config.tileSizes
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
                    entry.record.coordinates.every((coordinate, index) =>
                        range.start[index] <= coordinate && coordinate <= range.end[index])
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
                        ranges: [{ start: [1n, 60_000n, 0n], end: [2n, 120_000n, 4n] }],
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
