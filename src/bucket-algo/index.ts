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