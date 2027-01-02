import { IIdempotencyKey } from "./i-idempotency-key"
import { ISample } from "./i-sample"

export interface IUpsertTileDataResult {
    invocationToken: string,
    failedSamples: ISample[]
}

export type TTimeTagRange = {
    tagId: bigint,
    startTime: bigint,
    endTime: bigint
}

export interface ITileOperations {

    upsertTileData(
        shardName: string,
        tileNameToSamplesMap: Readonly<Map<string, ISample[]>>,
        mvccVersion: bigint,
        invocationToken: string,
        idempotencyKey: IIdempotencyKey
    ): Promise<IUpsertTileDataResult>

    queryRangeTileData(
        shardName: string,
        tileNameToTagTimeRangeMap: Readonly<Map<string, TTimeTagRange[]>>,
        maxMvccVersion: bigint,
        invocationToken: string,
        idempotencyKey: IIdempotencyKey
    ): Promise<ISample[]>
}