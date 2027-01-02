# Timeseries

## Ingestion

`ISample.meta` is a one-dimensional `number[]` shared by ingestion, query
results, and checkpoints.

`IngesterTask` accepts an `IIdempotencyKey` containing `producer` and `counter`.
The key is retained as an object in checkpoints and passed to each upsert.
`IngesterTask` only requires the `upsertTileData` operation from
`ITileOperations`. Upserts receive the shard, tile samples, MVCC version and
idempotency key, and return failed samples directly as `ISample[]`;
implementations should deduplicate retries per shard.

Ingestion and query tasks use checkpoint version 1.

## Query ranges

`QueryRangeTask` queries a list of `{ tagId, startTime, endTime }` ranges.
Times are non-negative integer milliseconds and both bounds are inclusive;
tag IDs must also be non-negative. Ranges for the same tag are merged when
they overlap or touch. The task splits them at tile boundaries, routes each
tile using the same resolver and HRW configuration as ingestion, and queries
all involved shards concurrently.
The supplied configuration must already be validated, including positive
tile and time bucket sizes.

The caller supplies `maxMvccVersion` and an `idempotencyKey`. The version
and key are kept for retries. Tile implementations must apply the provided inclusive
ranges as a union per tile, return each matching stored sample once, and
filter out versions above `maxMvccVersion`. Returned samples are not sorted.

On cancellation, the task waits for a shard to complete, checkpoints its
results, and resumes only pending shards. Already-started queries are not
cancelled and may overlap their retries. Query errors are propagated.
Checkpoint and result metadata both use `number[]`. The project's BigInt
serializer follows JSON semantics, so use finite metadata numbers when
persisting checkpoints.

```typescript
import { QueryRangeTask, TaskFlowExecutionEngine } from "node-apparatus";

const task = new QueryRangeTask(config, resolver, tileOperations);
const engine = new TaskFlowExecutionEngine<{ queryRange: QueryRangeTask }>();
engine.register("queryRange", task);
const outcome = await engine.registeredExecute("queryRange", {
    type: "input",
    input: {
        ranges: [{ tagId: 1n, startTime: 60_000n, endTime: 120_000n }],
        maxMvccVersion: 2n,
        idempotencyKey: { producer: "reader", counter: 1 }
    }
}, new AbortController().signal);
```

For a complete runnable example that also resumes suspended executions, run
`npm run build && node dist/src/timeseries/examples/in-memory-query-range.js`.
