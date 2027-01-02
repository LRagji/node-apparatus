import { BoundedMap, EBoundedMapPolicy } from "../../bounded-map";
import { bucketFindBigInt, HRW } from "../../bucket-algo";
import { IExecutionContext, IStepResult, ITaskWithCheckpoints } from "../../task-flow";
import { deriveConfig, IConfig, IDerivedConfig } from "../common/i-config";
import { IIdempotencyKey } from "../common/i-idempotency-key";
import { ITileRecord } from "../common/i-tile-record";
import { ITileOperations, TTileRange } from "../common/i-tile-operation";
import { ITileResolver } from "../common/i-tile-resolver";
import { BucketTileResolver } from "../defaults/bucket-tile-resolver";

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
    private readonly config: IDerivedConfig;

    constructor(
        config: IConfig,
        private readonly tileOperations: Pick<ITileOperations<TRecord>, "queryRangeTileData">,
        private readonly HRWCache = new BoundedMap<string, number>(1000_000, EBoundedMapPolicy.LRU),
        private readonly tileResolver: ITileResolver = new BucketTileResolver()
    ) {
        this.config = deriveConfig(config);
    }

    public async initialize(input: IQueryRangeInput): Promise<IQueryRangeSerializedState<TRecord>> {
        for (const range of input.ranges) {
            if (range.start.length !== this.config.tileSizes.length ||
                range.end.length !== this.config.tileSizes.length ||
                range.start.some((start, index) => start < 0n || range.end[index] < start)) {
                throw new RangeError("Range bounds must match the configured dimension count, be non-negative, and have start <= end");
            }
        }
        return {
            ranges: input.ranges.map(range => ({ start: [...range.start], end: [...range.end] })),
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
            const queries = new Map<string, Map<string, TTileRange[]>>();
            for (const range of state.ranges) {
                const start = [...range.start];
                while (start.length > 0) {
                    const end = start.map((coordinate, index) => {
                        const bucketEnd = bucketFindBigInt(coordinate, this.config.tileSizes[index]) + this.config.tileSizes[index] - 1n;
                        return bucketEnd < range.end[index] ? bucketEnd : range.end[index];
                    });
                    const tile = this.tileResolver.resolveTileName(
                        this.config.logicalTilePrefix, start, this.config.tileSizes
                    );
                    const shard = HRW(tile, this.config.shardNameWeightMap, this.HRWCache);
                    const tiles = queries.get(shard) ?? new Map<string, TTileRange[]>();
                    const tileRanges = tiles.get(tile) ?? [];
                    QueryRangeTask.addRange(tileRanges, { start: [...start], end });
                    tiles.set(tile, tileRanges);
                    queries.set(shard, tiles);

                    let dimension = start.length - 1;
                    while (dimension >= 0 && end[dimension] === range.end[dimension]) dimension--;
                    if (dimension < 0) break;
                    start[dimension] = end[dimension] + 1n;
                    for (let index = dimension + 1; index < start.length; index++) start[index] = range.start[index];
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
                            tile, ranges.map(range => ({ start: [...range.start], end: [...range.end] }))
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

    private static mergeRanges(left: TTileRange, right: TTileRange): TTileRange | undefined {
        const contains = (outer: TTileRange, inner: TTileRange) =>
            outer.start.every((start, index) => start <= inner.start[index] && outer.end[index] >= inner.end[index]);
        if (contains(left, right)) return left;
        if (contains(right, left)) return right;

        let differingDimension = -1;
        for (let index = 0; index < left.start.length; index++) {
            if (left.start[index] === right.start[index] && left.end[index] === right.end[index]) continue;
            if (differingDimension !== -1 ||
                left.start[index] > right.end[index] + 1n ||
                right.start[index] > left.end[index] + 1n) return undefined;
            differingDimension = index;
        }
        if (differingDimension === -1) return left;
        const start = [...left.start];
        const end = [...left.end];
        const index = differingDimension;
        if (right.start[index] < start[index]) start[index] = right.start[index];
        if (right.end[index] > end[index]) end[index] = right.end[index];
        return { start, end };
    }

    private static addRange(ranges: TTileRange[], range: TTileRange): void {
        for (let index = 0; index < ranges.length;) {
            const merged = QueryRangeTask.mergeRanges(ranges[index], range);
            if (merged) {
                range = merged;
                ranges.splice(index, 1);
                index = 0;
            } else {
                index++;
            }
        }
        ranges.push(range);
        ranges.sort((left, right) => {
            for (let index = 0; index < left.start.length; index++) {
                if (left.start[index] !== right.start[index]) return left.start[index] < right.start[index] ? -1 : 1;
                if (left.end[index] !== right.end[index]) return left.end[index] < right.end[index] ? -1 : 1;
            }
            return 0;
        });
    }
}