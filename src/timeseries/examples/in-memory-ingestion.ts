import { setTimeout as delay } from 'node:timers/promises';
import { bucketFindBigInt } from "../../index.js";
import { TaskFlowExecutionEngine, TCheckpointExecutionRequest, TCompletedExecutionOutcome, TInputExecutionRequest, TSuspendedExecutionOutcome } from "../../task-flow/index.js";
import {
    IIngesterInput,
    IIngesterOutput,
    IngesterTask,
    IIngesterSerializedState,
    type IConfig,
    type ISample,
    type ITileResolver,
    type IUpsertTileOperation
} from "../index.js";

const config: IConfig = {
    shardPrefix: "tenant-1",
    tileTagSizeCount: 10n,
    timeTagSizeInMilliseconds: 60_000n,
    shardNameWeightMap: new Map([
        ["shard-a", 1],
        ["shard-b", 1]
    ])
};

const resolver: ITileResolver = {
    resolveTileName(prefix, tagId, time, tagBucketSize, timeBucketSize) {
        return `${prefix}:${bucketFindBigInt(tagId, tagBucketSize)}:${bucketFindBigInt(time, timeBucketSize)}`;
    }
};

class InMemoryUpsert implements IUpsertTileOperation {
    readonly stored = new Map<string, Map<string, ISample[]>>();
    private readonly completed = new Set<string>();

    async upsertTileData(
        shardName: string,
        tiles: ReadonlyMap<string, ISample[]>,
        _version: bigint,
        invocationToken: string,
        idempotencyKey: string
    ) {
        const minLatency = 500;
        const maxLatency = 1500;
        await delay(Math.floor(Math.random() * (maxLatency - minLatency + 1)) + minLatency); // Simulating random network or database latency
        const operationKey = JSON.stringify([idempotencyKey, shardName]);
        if (!this.completed.has(operationKey)) {
            let shard = this.stored.get(shardName);
            if (!shard) {
                shard = new Map();
                this.stored.set(shardName, shard);
            }
            for (const [tileName, samples] of tiles) {
                shard.set(tileName, [...(shard.get(tileName) ?? []), ...samples]);
            }
            this.completed.add(operationKey);
        }
        return { invocationToken, failedSamples: [] };
    }
}

async function main(): Promise<void> {
    const ingesterTaskKey = "ingester";
    const upsert = new InMemoryUpsert();
    const task = new IngesterTask(config, resolver, upsert);
    const engine = new TaskFlowExecutionEngine<{ ingester: IngesterTask }>();
    engine.register(ingesterTaskKey, task);
    const samples: ISample[] = [
        { tagId: 1n, time: 60_000n, value: 21.5, meta: [] },
        { tagId: 2n, time: 61_000n, value: 22, meta: [] },
        { tagId: 12n, time: 120_000n, value: 19.8, meta: [] }
    ];

    let outcome: TSuspendedExecutionOutcome<IIngesterSerializedState> | TCompletedExecutionOutcome<IIngesterOutput>;
    let functionParameter: TInputExecutionRequest<IIngesterInput> | TCheckpointExecutionRequest<IIngesterSerializedState>;
    do {
        if (outcome !== undefined && outcome != null) {
            //Continuation from previous suspended execution
            functionParameter = {
                type: "checkpoint",
                checkpoint: (outcome as TSuspendedExecutionOutcome<IIngesterSerializedState>).checkpoint
            } as TCheckpointExecutionRequest<IIngesterSerializedState>;
        }
        else {
            //Input case when there is no previous outcome
            functionParameter = {
                type: "input",
                input: { samples, idempotencyKey: { producer: "Producer1", counter: 0 } }
            } as TInputExecutionRequest<IIngesterInput>;
        }
        const abortSignal = AbortSignal.timeout(100);
        console.dir(functionParameter);
        outcome = await engine.registeredExecute(ingesterTaskKey, functionParameter, abortSignal);
    }
    while (outcome.status === "suspended")

    if (outcome.result.failedSamples.length > 0) {
        console.log("Failed samples:", outcome.result.failedSamples.length);
        throw new Error("Some samples failed to ingest");
    }
    // Print saved results
    printStoredSamples(upsert);
}

main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
});



function printStoredSamples(upsert: InMemoryUpsert) {
    const savedResults: Array<{ ShardName: string; TileName: string; SampleCount: number; }> = [];
    for (const [shard, tiles] of upsert.stored) {
        for (const [tile, tileSamples] of tiles) {
            savedResults.push({
                ShardName: shard,
                TileName: tile,
                SampleCount: tileSamples.length
            });
        }
    }
    console.table(savedResults);
}
/** 
 * Run the in-memory ingestion example
 * npm run build && node dist/src/timeseries/examples/in-memory-ingestion.js 
 */