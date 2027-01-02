
export interface IConfig {
    logicalTilePrefix: string;
    tileSizes: readonly bigint[];
    shardNameWeightMap: Map<string, number>;
}

export interface IDerivedConfig { } 