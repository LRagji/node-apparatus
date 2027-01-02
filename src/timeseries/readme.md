# Timeseries ingestion

`IngesterTask` accepts an `IIdempotencyKey` containing `producer` and `counter`.
The key is retained as an object in checkpoints and passed to each
`IUpsertTileOperation` so implementations can deduplicate retries per shard.

The checkpoint format is version 2. Version 1 checkpoints contain a string
key and are rejected; migrate or complete them with the previous version
before resuming with this version.
