# Timeseries ingestion

`IngesterTask` accepts an `IIdempotencyKey` containing `producer` and `counter`.
The key is retained as an object in checkpoints and passed to each upsert.
`IngesterTask` only requires the `upsertTileData` operation from
`ITileOperations`, so implementations can deduplicate retries per shard.

The current task version is 1. Older version 1 checkpoints may contain a
string key, but the engine checks only the task version, not the key's shape.
Migrate those keys to `IIdempotencyKey` before resuming.
