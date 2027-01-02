import { BoundedMap, EBoundedMapPolicy } from "../bounded-map";
import { HRW } from "../bucket-algo";
import { IDiagnostic, IExecutionContext, IStepResult, ITaskWithCheckpoints } from "../task-flow";
import { IConfig } from "./common/i-config";
import { IIdempotencyKey } from "./common/i-idempotency-key";
import { ISample } from "./common/i-sample";
import { ITileResolver } from "./common/i-tile-resolver";
import { ITileOperations } from "./common/i-tile-operation";


export interface IIngesterSerializedState {
    mvccVersion: bigint;
    samples: ISample[];
    tileToSampleIndexMap: Array<[string, number[]]>;
    shardToTileMap: Array<[string, string[]]>;
    currentStep: number;
    failedSamples: ISample[];
    idempotencyKey: IIdempotencyKey;
}

export interface IIngesterInput {
    samples: ISample[];
    idempotencyKey: IIdempotencyKey;
}

export interface IIngesterOutput {
    failedSamples: ISample[];
}

export class IngesterTask implements ITaskWithCheckpoints<IIngesterInput, IIngesterSerializedState, IIngesterOutput> {

    public readonly type: string = "IngesterTask";
    public readonly version: number = 1;

    constructor(
        private readonly config: IConfig,
        private readonly tileResolver: ITileResolver,
        private readonly upsertTileOperation: Pick<ITileOperations, "upsertTileData">,
        private readonly HRWCache = new BoundedMap<string, number>(1000_000, EBoundedMapPolicy.LRU)
    ) { }

    public async initialize(input: IIngesterInput): Promise<IIngesterSerializedState> {
        return {
            mvccVersion: BigInt(Date.now()),
            samples: input.samples,
            tileToSampleIndexMap: new Array<[string, number[]]>(),//Not a map cause this has to be serializable
            shardToTileMap: new Array<[string, string[]]>(),
            currentStep: 0,
            failedSamples: [],
            idempotencyKey: { ...input.idempotencyKey }
        } as IIngesterSerializedState;
    }

    public async step(state: Readonly<IIngesterSerializedState>, context: IExecutionContext, diagnostic?: IDiagnostic): Promise<IStepResult<IIngesterSerializedState, IIngesterOutput>> {
        //STEPS
        //1. Iterate over the samples and populate the tileMap accordingly.
        //1.5. Process tileMap and determine which tiles belong to this shard using HRW
        //2. Process it accordingly.

        //Step1 -only if this is input call
        if (state.currentStep === 0) {
            const tileMap = new Map<string, number[]>();
            const shardToTileMap = new Map<string, string[]>();
            for (const [index, sample] of state.samples.entries()) {
                const tileName = this.tileResolver.resolveTileName(this.config.shardPrefix, sample.tagId, sample.time, this.config.tileTagSizeCount, this.config.timeTagSizeInMilliseconds);
                if (!tileMap.has(tileName)) {
                    tileMap.set(tileName, []);
                    //Map tile to correct shards.
                    const shardName = HRW(tileName, this.config.shardNameWeightMap, this.HRWCache);
                    const existingTiles = shardToTileMap.get(shardName) || [];
                    existingTiles.push(tileName);
                    shardToTileMap.set(shardName, existingTiles);
                }
                tileMap.get(tileName)!.push(index);
            }

            //Forcing a yield here as this state should be serialized and returned.
            return {
                done: tileMap.size === 0,
                state: { ...state, tileToSampleIndexMap: Array.from(tileMap.entries()), currentStep: 1, shardToTileMap: Array.from(shardToTileMap.entries()) },
                result: { failedSamples: new Array<ISample>() }
            }
        }
        //Step2 - Shard Tile Mapping
        type InvocationContext = { shardName: string };
        if (state.currentStep === 1) {
            const tileMap = new Map(state.tileToSampleIndexMap);
            const shardToTileMap = new Map(state.shardToTileMap);
            const failedSamples: ISample[] = Array.from(state.failedSamples) ?? [];
            const invocationMap = new Map<string, InvocationContext>();
            let promiseHandles = Array.from(shardToTileMap.entries())
                .map((entry, index,) => {
                    const shardName = entry[0];
                    const tileNames = entry[1];
                    const tileSampleMap = new Map<string, ISample[]>();
                    for (const tileName of tileNames) {
                        const sampleIndexList = tileMap.get(tileName) || [];
                        tileSampleMap.set(tileName, sampleIndexList.map(i => state.samples[i]));
                    }
                    const invocationToken = index.toString();
                    invocationMap.set(invocationToken, { shardName });
                    return this.upsertTileOperation.upsertTileData(shardName, tileSampleMap, state.mvccVersion, invocationToken, state.idempotencyKey);
                });

            //Trying to cooperate with the cancellation signal by yielding control while promises are still pending.
            //Initial loop will queue all executions in parallel with idempotency keys to ensure safe retries.
            //While loop just checks for completed promises and updates the state accordingly until signal is aborted.
            do {
                const completedResult = await Promise.race(promiseHandles.filter(p => p !== null));
                const completedPromiseIndex = parseInt(completedResult.invocationToken, 10);
                //Set the completed promise handle to null to indicate it has finished.
                if (completedPromiseIndex > -1 && completedPromiseIndex < promiseHandles.length) {
                    promiseHandles[completedPromiseIndex] = null;
                }
                const invocationContext = invocationMap.get(completedResult.invocationToken)!;
                const shardTiles = shardToTileMap.get(invocationContext.shardName) || [];
                shardToTileMap.delete(invocationContext.shardName);
                for (const tileName of shardTiles) {
                    tileMap.delete(tileName);
                }
                failedSamples.push(...completedResult.failedSamples);
            }
            while (context.signal.aborted === false && promiseHandles.some(p => p !== null))

            return {
                done: promiseHandles.every(p => p === null),
                state: {
                    ...state,
                    failedSamples,
                    tileToSampleIndexMap: Array.from(tileMap.entries()),
                    shardToTileMap: Array.from(shardToTileMap.entries())
                },
                result: { failedSamples }
            }
        }
    }
}