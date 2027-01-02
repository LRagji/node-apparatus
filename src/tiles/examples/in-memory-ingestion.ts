import { boundedRandomDelay, bucketFindBigInt } from "../../index.js";
import { TaskFlowExecutionEngine, TCheckpointExecutionRequest, TCompletedExecutionOutcome, TInputExecutionRequest, TSuspendedExecutionOutcome } from "../../task-flow/index.js";
import {
    IUpsertInput,
    IUpsertOutput,
    UpsertTask,
    IUpsertSerializedState,
    type IConfig,
    type IIdempotencyKey,
    type ITileRecord,
    type ITileResolver,
    type ITileOperations
} from "../index.js";

const config: IConfig = {
    logicalTilePrefix: "tenant-1",
    tileSizeX: 10n,
    tileSizeY: 60_000n,
    shardNameWeightMap: new Map([
        ["shard-a", 1],
        ["shard-b", 1]
    ])
};

const resolver: ITileResolver = {
    resolveTileName(prefix, dimensionX, dimensionY, xBucketSize, yBucketSize) {
        return `${prefix}:${bucketFindBigInt(dimensionX, xBucketSize)}:${bucketFindBigInt(dimensionY, yBucketSize)}`;
    }
};

interface ExampleRecord extends ITileRecord {
    label: string;
}

class InMemoryUpsert implements Pick<ITileOperations<ExampleRecord>, "upsertTileData"> {
    readonly stored = new Map<string, Map<string, ExampleRecord[]>>();
    private readonly completed = new Set<string>();

    async upsertTileData(
        shardName: string,
        tiles: ReadonlyMap<string, ExampleRecord[]>,
        _version: bigint,
        idempotencyKey: IIdempotencyKey
    ) {
        const minLatency = 500;
        const maxLatency = 1500;
        await boundedRandomDelay(minLatency, maxLatency); // Simulating random network or database latency
        const operationKey = JSON.stringify([idempotencyKey.producer, idempotencyKey.counter, shardName]);
        if (!this.completed.has(operationKey)) {
            let shard = this.stored.get(shardName);
            if (!shard) {
                shard = new Map();
                this.stored.set(shardName, shard);
            }
            for (const [tileName, records] of tiles) {
                shard.set(tileName, [...(shard.get(tileName) ?? []), ...records]);
            }
            this.completed.add(operationKey);
        }
        return [];
    }
}

async function main(): Promise<void> {
    const upsertTaskKey = "upsert";
    const upsert = new InMemoryUpsert();
    const task = new UpsertTask<ExampleRecord>(config, resolver, upsert);
    const engine = new TaskFlowExecutionEngine<{ upsert: UpsertTask<ExampleRecord> }>();
    engine.register(upsertTaskKey, task);
    const records: ExampleRecord[] = [
        { dimensionX: 1n, dimensionY: 60_000n, label: "first" },
        { dimensionX: 2n, dimensionY: 61_000n, label: "second" },
        { dimensionX: 12n, dimensionY: 120_000n, label: "third" }
    ];

    let outcome: TSuspendedExecutionOutcome<IUpsertSerializedState<ExampleRecord>> | TCompletedExecutionOutcome<IUpsertOutput<ExampleRecord>>;
    let functionParameter: TInputExecutionRequest<IUpsertInput<ExampleRecord>> | TCheckpointExecutionRequest<IUpsertSerializedState<ExampleRecord>>;
    let continuationCounter = 0;
    do {
        if (outcome !== undefined && outcome != null) {
            //Continuation from previous suspended execution
            functionParameter = {
                type: "checkpoint",
                checkpoint: (outcome as TSuspendedExecutionOutcome<IUpsertSerializedState<ExampleRecord>>).checkpoint
            } as TCheckpointExecutionRequest<IUpsertSerializedState<ExampleRecord>>;
        }
        else {
            //Input case when there is no previous outcome
            functionParameter = {
                type: "input",
                input: { records, idempotencyKey: { producer: "Producer1", counter: 0 } }
            } as TInputExecutionRequest<IUpsertInput<ExampleRecord>>;
        }
        const abortSignal = AbortSignal.timeout(100);
        console.log(`Function(${continuationCounter}) parameter:`);
        console.dir(functionParameter, { depth: null });
        outcome = await engine.registeredExecute(upsertTaskKey, functionParameter, abortSignal);
        continuationCounter++;
    }
    while (outcome.status === "suspended")

    if (outcome.result.failedRecords.length > 0) {
        console.log("Failed records:", outcome.result.failedRecords.length);
        throw new Error("Some records failed to ingest");
    }
    // Print saved results
    printStoredRecords(upsert);
}

main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
});



function printStoredRecords(upsert: InMemoryUpsert) {
    const savedResults: Array<{ ShardName: string; TileName: string; RecordCount: number; }> = [];
    for (const [shard, tiles] of upsert.stored) {
        for (const [tile, tileRecords] of tiles) {
            savedResults.push({
                ShardName: shard,
                TileName: tile,
                RecordCount: tileRecords.length
            });
        }
    }
    console.table(savedResults);
}
/** 
 * Run the in-memory ingestion example
 * npm run build && node dist/src/tiles/examples/in-memory-ingestion.js 
 */