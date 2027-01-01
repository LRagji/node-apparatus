# Bucket Algorithm

The bucket algorithm maps an item ID to the starting ID of the fixed-width bucket that contains it. Use `bucketFind` for JavaScript numbers or `bucketFindBigInt` when IDs need `bigint` precision.

## Functions

### `bucketFind(inputItemId: number, bucketWidth: number): number`

Returns the bucket's starting ID for a numeric item ID.

### `bucketFindBigInt(inputItemId: bigint, bucketWidth: bigint): bigint`

Returns the bucket's starting ID without losing precision for large IDs.

Both functions expect a non-negative integer ID and a positive integer bucket width. The bucket width must not be zero.

### `HRW(itemId: string, shards: Map<string, number>, preHashedCache?: Map<string, number>): string`

Returns the shard selected by weighted highest-random-weight (rendezvous) hashing.
Each map key is a shard ID and its value is a positive, finite relative weight.
The map must not be empty; invalid weights and empty maps throw `RangeError`.
Selection is deterministic regardless of map insertion order. Adding or removing
a shard only remaps items to or from that shard. The hash uses SHA-256 over the
UTF-8 JSON encoding of `[itemId, shardId]`. Its first six bytes form a
big-endian integer `h`; the selected shard minimizes
`log(-log((h + 1) / (2 ** 48 + 1))) - log(weight)`, with shard ID breaking ties.

The optional caller-owned cache maps `JSON.stringify([itemId, shardId])` to its
uniform value `(h + 1) / (2 ** 48 + 1)`. Missing entries are computed and stored;
existing entries are reused, including when shard weights change. Preloaded
values must be the correct finite numbers strictly between 0 and 1; invalid
values throw `RangeError`. The caller manages eviction: the cache can grow by one
entry per item/shard pair.

## Example

```typescript
import { bucketFind, bucketFindBigInt, HRW } from "node-apparatus";

console.log(bucketFind(27, 10)); // 20
console.log(bucketFindBigInt(9007199254740999n, 10n)); // 9007199254740990n
const cache = new Map<string, number>();
const shards = new Map([["shard-a", 1], ["shard-b", 2]]);
console.log(HRW("item-1", shards, cache));
console.log(HRW("item-1", shards, cache)); // reuses the cached values
```

Separate runnable examples are in the [`examples`](./examples/) directory.
