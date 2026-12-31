# Bucket Algorithm

The bucket algorithm maps an item ID to the starting ID of the fixed-width bucket that contains it. Use `bucketFind` for JavaScript numbers or `bucketFindBigInt` when IDs need `bigint` precision.

## Functions

### `bucketFind(inputItemId: number, bucketWidth: number): number`

Returns the bucket's starting ID for a numeric item ID.

### `bucketFindBigInt(inputItemId: bigint, bucketWidth: bigint): bigint`

Returns the bucket's starting ID without losing precision for large IDs.

Both functions expect a non-negative integer ID and a positive integer bucket width. The bucket width must not be zero.

## Example

```typescript
import { bucketFind, bucketFindBigInt } from "node-apparatus";

console.log(bucketFind(27, 10)); // 20
console.log(bucketFindBigInt(9007199254740999n, 10n)); // 9007199254740990n
```

Separate runnable examples are in the [`examples`](./examples/) directory.
