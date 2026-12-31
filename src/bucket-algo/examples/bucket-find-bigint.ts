import { bucketFindBigInt } from "../../index.js";

const inputItemId = 9007199254740999n;
const bucketWidth = 10n;

console.log(bucketFindBigInt(inputItemId, bucketWidth)); // 9007199254740990n
