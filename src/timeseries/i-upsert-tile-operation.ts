import { ISample } from "./i-sample"

export interface IUpsertTileDataResult {
    invocationToken: string,
    failedSamples: ISample[]
}

export interface IUpsertTileOperation {
    upsertTileData(
        shardName: string,
        tileNameToSamplesMap: Readonly<Map<string, ISample[]>>,
        mvccVersion: bigint,
        invocationToken: string,
        idempotencyKey: string)
        : Promise<IUpsertTileDataResult>
}