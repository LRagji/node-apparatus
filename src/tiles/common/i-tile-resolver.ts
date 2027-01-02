
export interface ITileResolver {
    resolveTileName(logicalTilePrefix: string, coordinates: readonly bigint[], tileSizes: readonly bigint[]): string;
}