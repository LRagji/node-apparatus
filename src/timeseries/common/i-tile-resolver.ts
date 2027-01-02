
export interface ITileResolver {
    resolveTileName(shardPrefix: string, tagId: bigint, time: bigint, tagBucketSize: bigint, timeBucketSize: bigint): string;
}