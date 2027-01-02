import { BoundedMap, EBoundedMapPolicy } from "../../bounded-map";
import { bucketFindBigInt, HRW } from "../../bucket-algo";
import { IExecutionContext, IStepResult, ITaskWithCheckpoints } from "../../task-flow";
import { IConfig } from "../common/i-config";
import { IIdempotencyKey } from "../common/i-idempotency-key";
import { ITileRecord } from "../common/i-tile-record";
import { ITileOperations, TTileRange } from "../common/i-tile-operation";
import { ITileResolver } from "../common/i-tile-resolver";

type TShardQuery = [string, Array<[string, TTileRange[]]>];

export interface IQueryRangeInput {
    ranges: TTileRange[];
    maxMvccVersion: bigint;
    idempotencyKey: IIdempotencyKey;
}

export interface IQueryRangeSerializedState<TRecord extends ITileRecord = ITileRecord> {
    ranges: TTileRange[];
    maxMvccVersion: bigint;
    idempotencyKey: IIdempotencyKey;
    currentStep: number;
    pendingQueries: TShardQuery[];
    records: TRecord[];
}

export interface IQueryRangeOutput<TRecord extends ITileRecord = ITileRecord> {
    records: TRecord[];
}

export class QueryRangeTask<TRecord extends ITileRecord = ITileRecord>
    implements ITaskWithCheckpoints<IQueryRangeInput, IQueryRangeSerializedState<TRecord>, IQueryRangeOutput<TRecord>> {
    public readonly type = "QueryRangeTask";
    public readonly version = 1;

    constructor(
        private readonly config: IConfig,
        private readonly tileResolver: ITileResolver,
        private readonly tileOperations: Pick<ITileOperations<TRecord>, "queryRangeTileData">,
        private readonly HRWCache = new BoundedMap<string, number>(1000_000, EBoundedMapPolicy.LRU)
    ) { }

    public async initialize(input: IQueryRangeInput): Promise<IQueryRangeSerializedState<TRecord>> {
        for (const range of input.ranges) {
            if (range.dimensionX < 0n || range.startY < 0n || range.endY < range.startY) {
                throw new RangeError("X and Y coordinates must be non-negative, and startY must not exceed endY");
            }
        }
        return {
            ranges: input.ranges.map(range => ({ ...range })),
            maxMvccVersion: input.maxMvccVersion,
            idempotencyKey: { ...input.idempotencyKey },
            currentStep: 0,
            pendingQueries: [],
            records: []
        };
    }

    public async step(state: Readonly<IQueryRangeSerializedState<TRecord>>, context: IExecutionContext)
        : Promise<IStepResult<IQueryRangeSerializedState<TRecord>, IQueryRangeOutput<TRecord>>> {
        if (state.currentStep === 0) {
            const rangesByX = new Map<bigint, TTileRange[]>();
            for (const range of state.ranges) {
                const ranges = rangesByX.get(range.dimensionX) ?? [];
                ranges.push({ ...range });
                rangesByX.set(range.dimensionX, ranges);
            }

            const queries = new Map<string, Map<string, TTileRange[]>>();
            for (const ranges of rangesByX.values()) {
                ranges.sort((a, b) => a.startY < b.startY ? -1 : a.startY > b.startY ? 1 : 0);
                const merged: TTileRange[] = [];
                for (const range of ranges) {
                    const previous = merged[merged.length - 1];
                    if (previous && range.startY <= previous.endY + 1n) {
                        if (range.endY > previous.endY) previous.endY = range.endY;
                    } else {
                        merged.push({ ...range });
                    }
                }

                for (const range of merged) {
                    let start = range.startY;
                    while (start <= range.endY) {
                        const bucketStart = bucketFindBigInt(start, this.config.tileSizeY);
                        const bucketEnd = bucketStart + this.config.tileSizeY - 1n;
                        const end = bucketEnd < range.endY ? bucketEnd : range.endY;
                        const tile = this.tileResolver.resolveTileName(
                            this.config.logicalTilePrefix, range.dimensionX, start,
                            this.config.tileSizeX, this.config.tileSizeY
                        );
                        const shard = HRW(tile, this.config.shardNameWeightMap, this.HRWCache);
                        const tiles = queries.get(shard) ?? new Map<string, TTileRange[]>();
                        const tileRanges = tiles.get(tile) ?? [];
                        tileRanges.push({ dimensionX: range.dimensionX, startY: start, endY: end });
                        tiles.set(tile, tileRanges);
                        queries.set(shard, tiles);
                        start = end + 1n;
                    }
                }
            }
            const pendingQueries: TShardQuery[] = Array.from(queries, ([shard, tiles]) => [shard, Array.from(tiles)]);
            return {
                done: pendingQueries.length === 0,
                state: { ...state, currentStep: 1, pendingQueries },
                result: { records: [] }
            };
        }

        if (state.currentStep === 1) {
            const pendingQueries = new Map(state.pendingQueries);
            const records = [...state.records];
            const promises = new Map(Array.from(pendingQueries, ([shard, tiles]) => [
                shard,
                Promise.resolve()// This helps ensuring the query is executed asynchronously and we are safe from synchronous exceptions
                    .then(() => this.tileOperations.queryRangeTileData(
                        shard, new Map(tiles.map(([tile, ranges]) => [
                            tile, ranges.map(range => ({ ...range }))
                        ])), state.maxMvccVersion, { ...state.idempotencyKey }
                    ))
                    .then(result => ({ shard, result }))
            ]));

            while (promises.size > 0) {
                const completed = await Promise.race(promises.values());
                promises.delete(completed.shard);
                pendingQueries.delete(completed.shard);
                for (const record of completed.result) records.push(record);
                if (context.signal.aborted) break;
            }

            return {
                done: pendingQueries.size === 0,
                state: { ...state, pendingQueries: Array.from(pendingQueries), records },
                result: { records }
            };
        }
        throw new Error(`Unknown query range step: ${state.currentStep}`);
    }
}