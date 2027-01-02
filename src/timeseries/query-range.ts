import { BoundedMap, EBoundedMapPolicy } from "../bounded-map";
import { bucketFindBigInt, HRW } from "../bucket-algo";
import { IExecutionContext, IStepResult, ITaskWithCheckpoints } from "../task-flow";
import { IConfig } from "./common/i-config";
import { IIdempotencyKey } from "./common/i-idempotency-key";
import { ISample } from "./common/i-sample";
import { ITileOperations, TTimeTagRange } from "./common/i-tile-operation";
import { ITileResolver } from "./common/i-tile-resolver";

type TShardQuery = [string, Array<[string, TTimeTagRange[]]>];

export interface IQueryRangeInput {
    ranges: TTimeTagRange[];
    maxMvccVersion: bigint;
    idempotencyKey: IIdempotencyKey;
}

export interface IQueryRangeSerializedState {
    ranges: TTimeTagRange[];
    maxMvccVersion: bigint;
    idempotencyKey: IIdempotencyKey;
    currentStep: number;
    pendingQueries: TShardQuery[];
    samples: ISample[];
}

export interface IQueryRangeOutput {
    samples: ISample[];
}

export class QueryRangeTask implements ITaskWithCheckpoints<IQueryRangeInput, IQueryRangeSerializedState, IQueryRangeOutput> {
    public readonly type = "QueryRangeTask";
    public readonly version = 1;

    constructor(
        private readonly config: IConfig,
        private readonly tileResolver: ITileResolver,
        private readonly tileOperations: Pick<ITileOperations, "queryRangeTileData">,
        private readonly HRWCache = new BoundedMap<string, number>(1000_000, EBoundedMapPolicy.LRU)
    ) { }

    public async initialize(input: IQueryRangeInput): Promise<IQueryRangeSerializedState> {
        for (const range of input.ranges) {
            if (range.tagId < 0n || range.startTime < 0n || range.endTime < range.startTime) {
                throw new RangeError("Tag IDs and times must be non-negative, and startTime must not exceed endTime");
            }
        }
        return {
            ranges: input.ranges.map(range => ({ ...range })),
            maxMvccVersion: input.maxMvccVersion,
            idempotencyKey: { ...input.idempotencyKey },
            currentStep: 0,
            pendingQueries: [],
            samples: []
        };
    }

    public async step(state: Readonly<IQueryRangeSerializedState>, context: IExecutionContext)
        : Promise<IStepResult<IQueryRangeSerializedState, IQueryRangeOutput>> {
        if (state.currentStep === 0) {
            const rangesByTag = new Map<bigint, TTimeTagRange[]>();
            for (const range of state.ranges) {
                const ranges = rangesByTag.get(range.tagId) ?? [];
                ranges.push({ ...range });
                rangesByTag.set(range.tagId, ranges);
            }

            const queries = new Map<string, Map<string, TTimeTagRange[]>>();
            for (const ranges of rangesByTag.values()) {
                ranges.sort((a, b) => a.startTime < b.startTime ? -1 : a.startTime > b.startTime ? 1 : 0);
                const merged: TTimeTagRange[] = [];
                for (const range of ranges) {
                    const previous = merged[merged.length - 1];
                    if (previous && range.startTime <= previous.endTime + 1n) {
                        if (range.endTime > previous.endTime) previous.endTime = range.endTime;
                    } else {
                        merged.push({ ...range });
                    }
                }

                for (const range of merged) {
                    let start = range.startTime;
                    while (start <= range.endTime) {
                        const bucketStart = bucketFindBigInt(start, this.config.tileTimeSizeInMilliseconds);
                        const bucketEnd = bucketStart + this.config.tileTimeSizeInMilliseconds - 1n;
                        const end = bucketEnd < range.endTime ? bucketEnd : range.endTime;
                        const tile = this.tileResolver.resolveTileName(
                            this.config.logicalTilePrefix, range.tagId, start,
                            this.config.tileTagSizeCount, this.config.tileTimeSizeInMilliseconds
                        );
                        const shard = HRW(tile, this.config.shardNameWeightMap, this.HRWCache);
                        const tiles = queries.get(shard) ?? new Map<string, TTimeTagRange[]>();
                        const tileRanges = tiles.get(tile) ?? [];
                        tileRanges.push({ tagId: range.tagId, startTime: start, endTime: end });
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
                result: { samples: [] }
            };
        }

        if (state.currentStep === 1) {
            const pendingQueries = new Map(state.pendingQueries);
            const samples = [...state.samples];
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
                for (const sample of completed.result) {
                    samples.push({ ...sample, meta: [...sample.meta] });
                }
                if (context.signal.aborted) break;
            }

            return {
                done: pendingQueries.size === 0,
                state: { ...state, pendingQueries: Array.from(pendingQueries), samples },
                result: {
                    samples: samples.map(sample => ({
                        ...sample,
                        meta: [...sample.meta]
                    }))
                }
            };
        }
        throw new Error(`Unknown query range step: ${state.currentStep}`);
    }
}