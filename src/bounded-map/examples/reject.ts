import { BoundedMap, EBoundedMapPolicy } from "../index.js";

const map = new BoundedMap<string, number>(2, EBoundedMapPolicy.REJECT);
map.set("a", 1).set("b", 2);

try {
    map.set("c", 3);
} catch (error) {
    if (!(error instanceof RangeError)) throw error;
    console.log(error.message); // Bounded map is full
}

console.log([...map]); // [["a", 1], ["b", 2]]: no entry was evicted
