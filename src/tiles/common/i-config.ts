
export interface IConfig {
    logicalTilePrefix: string;
    tileSizeX: bigint;
    tileSizeY: bigint;
    shardNameWeightMap: Map<string, number>;
}

export interface IDerivedConfig { } 