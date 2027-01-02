import { createHash } from "node:crypto";

export interface IConfig {
    tileSizes: readonly bigint[];
    shardNameWeightMap: Map<string, number>;
}

export interface IDerivedConfig extends IConfig {
    readonly logicalTilePrefix: string;
}

export function deriveConfig(config: IConfig): IDerivedConfig {
    const tileSizes = Object.freeze([...config.tileSizes]);
    if (tileSizes.length === 0) {
        throw new RangeError("At least one tile size is required");
    }
    for (const [index, size] of tileSizes.entries()) {
        if (size <= 0n) {
            throw new RangeError(`Tile size at dimension ${index} must be positive`);
        }
    }
    if (config.shardNameWeightMap.size === 0) {
        throw new RangeError("At least one shard is required");
    }
    for (const [shardName, weight] of config.shardNameWeightMap) {
        if (!Number.isFinite(weight) || weight <= 0) {
            throw new RangeError(`Shard ${JSON.stringify(shardName)} must have a positive finite weight`);
        }
    }
    const serializedTileSizes = JSON.stringify(tileSizes.map(size => size.toString()));
    return Object.freeze({
        ...config,
        tileSizes,
        logicalTilePrefix: createHash("sha256").update(serializedTileSizes).digest("hex")
    });
}