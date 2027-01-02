# Tiles

Resumable scatter-gather operations for upserting and querying records in
two-dimensional tiles. `ITileRecord` contains only `dimensionX` and
`dimensionY`, both `bigint`; consumers extend it with their own fields. Pass
the extended type to `ITileOperations`, `UpsertTask`, and `QueryRangeTask` to
preserve those fields in inputs, results, and checkpoint types.

`IConfig` supplies a logical tile prefix, positive `tileSizeX` and `tileSizeY`
bucket sizes, and the shard weights. The caller must provide a valid
configuration and an `ITileResolver` that consistently maps coordinates and
bucket sizes to tile names. Both tasks use that resolver and HRW to route
tiles to shards. For range queries, the resolver must use the configured Y
bucket boundaries.

## Upserts

[`UpsertTask`](./task/upsert-task.ts) accepts `records` and an
`idempotencyKey` (`producer` and `counter`). Its `upsertTileData` operation
receives a shard, a map of tile names to records, an MVCC version generated
when the task initializes, and the key. It returns failed records as
`TRecord[]`. Backends should deduplicate retries per shard using the key.

## Query ranges

[`QueryRangeTask`](./task/query-range-task.ts) accepts `ranges` of
`{ dimensionX, startY, endY }`, a caller-supplied `maxMvccVersion`, and an
`idempotencyKey`. Each range selects one non-negative X coordinate and an
inclusive range of non-negative Y coordinates; `startY` must not exceed
`endY`. Overlapping or adjacent ranges for the same X are merged, split at Y
tile boundaries, and grouped by shard for concurrent queries.

The backend's `queryRangeTileData` implementation must apply the provided
ranges as a union per tile, return each matching stored record once, and
exclude versions above `maxMvccVersion`. Returned records are not sorted.

```typescript
import {
    QueryRangeTask, UpsertTask, TaskFlowExecutionEngine,
    type IConfig, type ITileOperations, type ITileRecord, type ITileResolver
} from "node-apparatus";

interface SensorRecord extends ITileRecord {
    label: string;
    readings: number[];
}

declare const config: IConfig;
declare const resolver: ITileResolver;
declare const operations: ITileOperations<SensorRecord>;

const upsert = new UpsertTask<SensorRecord>(config, resolver, operations);
const query = new QueryRangeTask<SensorRecord>(config, resolver, operations);
const engine = new TaskFlowExecutionEngine<{
    upsert: UpsertTask<SensorRecord>;
    query: QueryRangeTask<SensorRecord>;
}>();
engine.register("upsert", upsert);
engine.register("query", query);

const outcome = await engine.registeredExecute("query", {
    type: "input",
    input: {
        ranges: [{ dimensionX: 1n, startY: 60n, endY: 120n }],
        maxMvccVersion: 2n,
        idempotencyKey: { producer: "reader", counter: 1 }
    }
}, new AbortController().signal);
```

## Checkpoints

Completed shard results are retained in the checkpoint; on resumption only
pending shards are retried. Cancellation is cooperative: already-started
operations are not cancelled and may overlap their retries. Errors propagate.

Both tasks use checkpoint version 1. `UpsertTask` retains the historical
`IngesterTask` type identifier, but older development checkpoints using
sample/tag/time fields are **not shape-compatible** with the current record
and coordinate fields.

Consumer-defined fields in persisted checkpoints must round-trip through the
chosen serializer. The included [BigInt serializer](../bigint-serializer/readme.md)
handles nested BigInts but otherwise follows JSON semantics: classes, dates,
maps, and non-finite numbers do not generally retain their original types or
values.

For runnable examples, run `npm run build` followed by
`node dist/src/tiles/examples/in-memory-ingestion.js` or
`node dist/src/tiles/examples/in-memory-query-range.js`.
