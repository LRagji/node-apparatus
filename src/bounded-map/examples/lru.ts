import { BoundedMap, EBoundedMapPolicy } from "../index.js";

const map = new BoundedMap<string, number>(2, EBoundedMapPolicy.LRU);
map.set("a", 1).set("b", 2);
map.get("a");
map.set("c", 3);

console.log([...map]); // [["a", 1], ["c", 3]]: "b" was least recently used
