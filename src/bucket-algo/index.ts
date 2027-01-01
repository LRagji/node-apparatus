import { createHash } from "node:crypto";

/**
 * Finds the starting ID of the bucket that contains the given input item.
 * @param inputItemId The ID of the item to find the bucket for
 * @param bucketWidth The width of each bucket
 * @returns The starting ID of the bucket that contains the input item
 */
export function bucketFind(inputItemId: number, bucketWidth: number): number {
    return inputItemId - (inputItemId % bucketWidth)
}

/**
 * Finds the starting ID of the bucket that contains the given input item.
 * @param inputItemId The ID of the item to find the bucket for
 * @param bucketWidth The width of each bucket
 * @returns The starting ID of the bucket that contains the input item
 */
export function bucketFindBigInt(inputItemId: bigint, bucketWidth: bigint): bigint {
    return inputItemId - (inputItemId % bucketWidth)
}

/**
 * Selects a shard using weighted rendezvous hashing.
 * Shard weights must be positive and finite, and the map must not be empty.
 * The optional cache maps JSON-encoded [itemId, shardId] pairs to uniform values.
 */
export function HRW(itemId: string, shards: Map<string, number>, preHashedCache?: Map<string, number>): string {
    if (shards.size === 0) {
        throw new RangeError("At least one shard is required");
    }

    let selectedShard = "";
    let bestScore = Infinity;

    for (const [shardId, weight] of shards) {
        if (!Number.isFinite(weight) || weight <= 0) {
            throw new RangeError(`Shard ${JSON.stringify(shardId)} must have a positive finite weight`);
        }

        const key = JSON.stringify([itemId, shardId]);
        let uniform: number;
        if (preHashedCache?.has(key)) {
            const cached = preHashedCache.get(key);
            if (typeof cached !== "number" || !Number.isFinite(cached) || cached <= 0 || cached >= 1) {
                throw new RangeError(`Cached value for ${key} must be a finite number between 0 and 1`);
            }
            uniform = cached;
        } else {
            const hash = createHash("sha256").update(key).digest();
            uniform = (hash.readUIntBE(0, 6) + 1) / (2 ** 48 + 1);
            preHashedCache?.set(key, uniform);
        }
        // Compare exponential race times in log space to avoid weight overflow.
        const score = Math.log(-Math.log(uniform)) - Math.log(weight);

        if (score < bestScore ||
            (score === bestScore && shardId < selectedShard)) {
            selectedShard = shardId;
            bestScore = score;
        }
    }

    return selectedShard;
}
