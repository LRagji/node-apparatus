import { IIdempotencyKey } from "./i-idempotency-key"
import { ITileRecord } from "./i-tile-record"

export type TTileRange = {
    dimensionX: bigint,
    startY: bigint,
    endY: bigint
}

export interface ITileOperations<TRecord extends ITileRecord = ITileRecord> {

    upsertTileData(
        shardName: string,
        tileNameToRecordsMap: Readonly<Map<string, TRecord[]>>,
        mvccVersion: bigint,
        idempotencyKey: IIdempotencyKey
    ): Promise<TRecord[]>

    queryRangeTileData(
        shardName: string,
        tileNameToRangeMap: Readonly<Map<string, TTileRange[]>>,
        maxMvccVersion: bigint,
        idempotencyKey: IIdempotencyKey
    ): Promise<TRecord[]>
}