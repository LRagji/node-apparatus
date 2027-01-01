import { BoundedMap, EBoundedMapPolicy } from "../index.js";

const map = new BoundedMap<string, number>(2, EBoundedMapPolicy.FIFO);
map.set("a", 1).set("b", 2);
map.get("a");
map.set("c", 3);

console.log([...map]); // [["b", 2], ["c", 3]]: "a" was inserted first
