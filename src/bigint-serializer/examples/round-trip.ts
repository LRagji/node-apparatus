import { deserializeBigInt, serializeBigInt } from "../../index.js";

const record = {
    id: 900719925474099312345n,
    balances: [0n, -42n],
    note: "$bigint:123"
};

const json = serializeBigInt(record);
console.log(json);
// {"id":"$bigint:900719925474099312345","balances":["$bigint:0","$bigint:-42"],"note":"$string:$bigint:123"}

const restored = deserializeBigInt<typeof record>(json);
console.log(restored.id === record.id); // true
console.log(restored.note); // $bigint:123
