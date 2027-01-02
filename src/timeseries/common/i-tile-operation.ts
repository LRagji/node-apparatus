import { IIdempotencyKey } from "./i-idempotency-key"
import { ISample } from "./i-sample"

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
        idempotencyKey: IIdempotencyKey
    ): Promise<ISample[]>

    queryRangeTileData(
        shardName: string,
        tileNameToTagTimeRangeMap: Readonly<Map<string, TTimeTagRange[]>>,
        maxMvccVersion: bigint,
        idempotencyKey: IIdempotencyKey
    ): Promise<ISample[]>
}