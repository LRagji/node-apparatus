
export interface ITileResolver {
    resolveTileName(logicalTilePrefix: string, dimensionX: bigint, dimensionY: bigint, xBucketSize: bigint, yBucketSize: bigint): string;
}