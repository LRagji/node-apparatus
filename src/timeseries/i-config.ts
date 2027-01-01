
export interface IConfig {
    shardPrefix: string;
    tileTagSizeCount: bigint;
    timeTagSizeInMilliseconds: bigint;
    shardNameWeightMap: Map<string, number>;
}

export interface IDerivedConfig { } 