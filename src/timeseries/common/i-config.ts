
export interface IConfig {
    logicalTilePrefix: string;
    tileTagSizeCount: bigint;
    tileTimeSizeInMilliseconds: bigint;
    shardNameWeightMap: Map<string, number>;
}

export interface IDerivedConfig { } 