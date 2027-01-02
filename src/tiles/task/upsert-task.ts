import { BoundedMap, EBoundedMapPolicy } from "../../bounded-map";
import { HRW } from "../../bucket-algo";
import { IDiagnostic, IExecutionContext, IStepResult, ITaskWithCheckpoints } from "../../task-flow";
import { deriveConfig, IConfig, IDerivedConfig } from "../common/i-config";
import { IIdempotencyKey } from "../common/i-idempotency-key";
import { ITileRecord } from "../common/i-tile-record";
import { ITileResolver } from "../common/i-tile-resolver";
import { ITileOperations } from "../common/i-tile-operation";
import { BucketTileResolver } from "../defaults/bucket-tile-resolver";


export interface IUpsertSerializedState<TRecord extends ITileRecord = ITileRecord> {
    mvccVersion: bigint;
    records: TRecord[];
    tileToRecordIndexMap: Array<[string, number[]]>;
    shardToTileMap: Array<[string, string[]]>;
    currentStep: number;
    failedRecords: TRecord[];
    idempotencyKey: IIdempotencyKey;
}

export interface IUpsertInput<TRecord extends ITileRecord = ITileRecord> {
    records: TRecord[];
    idempotencyKey: IIdempotencyKey;
}

export interface IUpsertOutput<TRecord extends ITileRecord = ITileRecord> {
    failedRecords: TRecord[];
}

export class UpsertTask<TRecord extends ITileRecord = ITileRecord>
    implements ITaskWithCheckpoints<IUpsertInput<TRecord>, IUpsertSerializedState<TRecord>, IUpsertOutput<TRecord>> {

    public readonly type: string = "UpsertTask";
    public readonly version: number = 1;
    private readonly config: IDerivedConfig;

    constructor(
        config: IConfig,
        private readonly upsertTileOperation: Pick<ITileOperations<TRecord>, "upsertTileData">,
        private readonly HRWCache = new BoundedMap<string, number>(1000_000, EBoundedMapPolicy.LRU),
        private readonly tileResolver: ITileResolver = new BucketTileResolver()
    ) {
        this.config = deriveConfig(config);
    }

    public async initialize(input: IUpsertInput<TRecord>): Promise<IUpsertSerializedState<TRecord>> {
        for (const record of input.records) {
            if (record.coordinates.length !== this.config.tileSizes.length ||
                record.coordinates.some(coordinate => coordinate < 0n)) {
                throw new RangeError("Record coordinates must be non-negative and match the configured dimension count");
            }
        }
        return {
            mvccVersion: BigInt(Date.now()),
            records: input.records,
            tileToRecordIndexMap: new Array<[string, number[]]>(),//Not a map cause this has to be serializable
            shardToTileMap: new Array<[string, string[]]>(),
            currentStep: 0,
            failedRecords: [],
            idempotencyKey: { ...input.idempotencyKey }
        };
    }

    public async step(state: Readonly<IUpsertSerializedState<TRecord>>, context: IExecutionContext, diagnostic?: IDiagnostic): Promise<IStepResult<IUpsertSerializedState<TRecord>, IUpsertOutput<TRecord>>> {
        //STEPS
        //1. Iterate over the records and populate the tileMap accordingly.
        //1.5. Process tileMap and determine which tiles belong to this shard using HRW
        //2. Process it accordingly.

        //Step1 -only if this is input call
        if (state.currentStep === 0) {
            const tileMap = new Map<string, number[]>();
            const shardToTileMap = new Map<string, string[]>();
            for (const [index, record] of state.records.entries()) {
                const tileName = this.tileResolver.resolveTileName(this.config.logicalTilePrefix, record.coordinates, this.config.tileSizes);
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
                state: { ...state, tileToRecordIndexMap: Array.from(tileMap.entries()), currentStep: 1, shardToTileMap: Array.from(shardToTileMap.entries()) },
                result: { failedRecords: new Array<TRecord>() }
            }
        }
        //Step2 - Shard Tile Mapping
        if (state.currentStep === 1) {
            const tileMap = new Map(state.tileToRecordIndexMap);
            const shardToTileMap = new Map(state.shardToTileMap);
            const failedRecords: TRecord[] = Array.from(state.failedRecords);
            const promiseHandles = new Map(Array.from(shardToTileMap, ([shardName, tileNames]) => {
                const tileRecordMap = new Map<string, TRecord[]>();
                for (const tileName of tileNames) {
                    const recordIndexList = tileMap.get(tileName) || [];
                    tileRecordMap.set(tileName, recordIndexList.map(i => state.records[i]));
                }
                return [
                    shardName,
                    Promise.resolve()
                        .then(() => this.upsertTileOperation.upsertTileData(
                            shardName, tileRecordMap, state.mvccVersion, { ...state.idempotencyKey }
                        ))
                        .then(result => ({ shardName, result }))
                ];
            }));

            //Trying to cooperate with the cancellation signal by yielding control while promises are still pending.
            //Initial loop will queue all executions in parallel with idempotency keys to ensure safe retries.
            //While loop just checks for completed promises and updates the state accordingly until signal is aborted.
            while (promiseHandles.size > 0) {
                const completed = await Promise.race(promiseHandles.values());
                promiseHandles.delete(completed.shardName);
                const shardTiles = shardToTileMap.get(completed.shardName) || [];
                shardToTileMap.delete(completed.shardName);
                for (const tileName of shardTiles) {
                    tileMap.delete(tileName);
                }
                failedRecords.push(...completed.result);
                if (context.signal.aborted) break;
            }

            return {
                done: promiseHandles.size === 0,
                state: {
                    ...state,
                    failedRecords,
                    tileToRecordIndexMap: Array.from(tileMap.entries()),
                    shardToTileMap: Array.from(shardToTileMap.entries())
                },
                result: { failedRecords }
            }
        }
    }
}