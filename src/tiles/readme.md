# Tiles

Resumable scatter-gather operations for upserting and querying records in
N-dimensional tiles. `ITileRecord` contains `coordinates: readonly bigint[]`;
consumers extend it with their own fields. Pass the extended type to
`ITileOperations`, `UpsertTask`, and `QueryRangeTask` to preserve those fields
in inputs, results, and checkpoint types.

`IConfig` supplies a logical tile prefix, `tileSizes: readonly bigint[]`, and
the shard weights. Each tile size corresponds to the coordinate at the same
index; the array fixes the dimension count for all records and queries in that
configuration. The caller must provide a valid configuration with at least
one dimension and positive tile sizes. Coordinates and query bounds are
non-negative and must match that dimension count.

An `ITileResolver` maps a coordinate array and tile sizes to a tile name.
It must use the configured bucket boundaries in every dimension and produce
the same name for all coordinates in a tile, and distinct names for different
tiles. Both tasks use that resolver and HRW to route tiles to shards. Keep the
dimension order, tile sizes, resolver, and shard configuration consistent
between operations and when resuming checkpoints.

## Upserts

[`UpsertTask`](./task/upsert-task.ts) accepts `records` and an
`idempotencyKey` (`producer` and `counter`). Its `upsertTileData` operation
receives a shard, a map of tile names to records, an MVCC version generated
when the task initializes, and the key. It returns failed records as
`TRecord[]`. Backends should deduplicate retries per shard using the key.

## Query ranges

[`QueryRangeTask`](./task/query-range-task.ts) accepts `ranges` of
`{ start, end }`, a caller-supplied `maxMvccVersion`, and an
`idempotencyKey`. Each bound is a coordinate array; each start coordinate
must be less than or equal to the corresponding end coordinate. All bounds
are inclusive. Each range represents an N-dimensional hyperrectangle; use
equal bounds for an exact coordinate in any dimension. Ranges are split at
tile boundaries in every dimension and grouped by shard for concurrent
queries. Overlapping ranges may remain separate where merging them would
include points outside their union.

The backend's `queryRangeTileData` implementation must apply the provided
ranges as a union per tile, return each matching stored record once, and
exclude versions above `maxMvccVersion`. Returned records are not sorted.
The number of intersected tiles grows as the product of the tile counts in
each dimension. Planning and checkpoints can therefore become large for wide
or high-dimensional queries; callers should bound their query ranges.

```typescript
import {
    QueryRangeTask, UpsertTask, TaskFlowExecutionEngine, bucketFindBigInt,
    type IConfig, type ITileOperations, type ITileRecord, type ITileResolver
} from "node-apparatus";

interface SensorRecord extends ITileRecord {
    label: string;
    readings: number[];
}

const config: IConfig = {
    logicalTilePrefix: "tenant-1",
    tileSizes: [10n, 100n, 5n],
    shardNameWeightMap: new Map([["shard-a", 1]])
};
const resolver: ITileResolver = {
    resolveTileName(prefix, coordinates, tileSizes) {
        return `${prefix}:${coordinates.map((value, i) => bucketFindBigInt(value, tileSizes[i])).join(":")}`;
    }
};
declare const operations: ITileOperations<SensorRecord>;

const upsert = new UpsertTask<SensorRecord>(config, resolver, operations);
const query = new QueryRangeTask<SensorRecord>(config, resolver, operations);
const engine = new TaskFlowExecutionEngine<{
    upsert: UpsertTask<SensorRecord>;
    query: QueryRangeTask<SensorRecord>;
}>();
engine.register("upsert", upsert);
engine.register("query", query);

const record: SensorRecord = { coordinates: [1n, 60n, 2n], label: "sensor", readings: [42] };
await engine.registeredExecute("upsert", {
    type: "input",
    input: { records: [record], idempotencyKey: { producer: "writer", counter: 1 } }
}, new AbortController().signal);

const outcome = await engine.registeredExecute("query", {
    type: "input",
    input: {
        ranges: [{ start: [1n, 60n, 0n], end: [2n, 120n, 4n] }],
        maxMvccVersion: BigInt(Date.now()),
        idempotencyKey: { producer: "reader", counter: 1 }
    }
}, new AbortController().signal);
```

## Checkpoints

Completed shard results are retained in the checkpoint; on resumption only
pending shards are retried. Cancellation is cooperative: already-started
operations are not cancelled and may overlap their retries. Errors propagate.

Both tasks use checkpoint version 1. Older upsert checkpoints using the
previous task type identifier are incompatible. Older development checkpoints
using sample/tag/time or two-dimensional record and range fields are **not
shape-compatible** with the N-dimensional fields.
N-dimensional checkpoints using the earlier spelling of the coordinates
field are also incompatible.

Consumer-defined fields in persisted checkpoints must round-trip through the
chosen serializer. The included [BigInt serializer](../bigint-serializer/readme.md)
handles nested BigInts but otherwise follows JSON semantics: classes, dates,
maps, and non-finite numbers do not generally retain their original types or
values.

For runnable examples, run `npm run build` followed by
`node dist/src/tiles/examples/in-memory-ingestion.js` or
`node dist/src/tiles/examples/in-memory-query-range.js`.
