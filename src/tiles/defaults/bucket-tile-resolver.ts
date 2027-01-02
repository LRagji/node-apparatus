import { bucketFindBigInt } from "../../bucket-algo";
import { ITileResolver } from "../common/i-tile-resolver";

export class BucketTileResolver implements ITileResolver {
    resolveTileName(logicalTilePrefix: string, coordinates: readonly bigint[], tileSizes: readonly bigint[]): string {
        if (coordinates.length === 0 || coordinates.length !== tileSizes.length) {
            throw new RangeError("Coordinates and tile sizes must have the same non-zero dimension count");
        }
        const buckets = coordinates.map((coordinate, index) => {
            if (coordinate < 0n || tileSizes[index] <= 0n) {
                throw new RangeError(`Coordinate and tile size at dimension ${index} must be non-negative and positive, respectively`);
            }
            return bucketFindBigInt(coordinate, tileSizes[index]);
        });
        return `${logicalTilePrefix}:${buckets.join(":")}`;
    }
}
