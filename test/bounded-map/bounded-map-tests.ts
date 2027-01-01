import assert from "node:assert";
import { describe, test } from "node:test";
import { BoundedMap, EBoundedMapPolicy } from "../../src/index.js";

describe("BoundedMap", () => {
    test("validates capacity and policy", () => {
        for (const capacity of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
            assert.throws(() => new BoundedMap(capacity), RangeError);
        }
        assert.throws(() => new BoundedMap(1, "invalid" as EBoundedMapPolicy), RangeError);
    });

    test("defaults to FIFO, preserving insertion order on reads and updates", () => {
        const map = new BoundedMap<string, number>(2);
        assert.strictEqual(map.set("a", 1), map);
        map.set("b", 2);
        map.get("a");
        map.set("a", 3);
        map.set("c", 4);
        assert.deepStrictEqual([...map], [["b", 2], ["c", 4]]);
        assert.strictEqual(map.size, 2);
    });

    test("LRU refreshes existing entries on get and set, including undefined values", () => {
        const map = new BoundedMap<string | undefined, number | undefined>(2, EBoundedMapPolicy.LRU);
        map.set(undefined, undefined).set("b", 2);
        assert.strictEqual(map.get(undefined), undefined);
        map.set("c", 3);
        assert.strictEqual(map.has("b"), false);
        map.set(undefined, 4);
        map.set("d", 5);
        assert.deepStrictEqual([...map], [[undefined, 4], ["d", 5]]);
        assert.strictEqual(map.get("missing"), undefined);
    });

    test("FIFO can evict an undefined key", () => {
        const map = new BoundedMap<string | undefined, number>(1);
        map.set(undefined, 1).set("a", 2);
        assert.deepStrictEqual([...map], [["a", 2]]);
    });

    test("reject policy allows updates but leaves the map unchanged on overflow", () => {
        const map = new BoundedMap<string, number>(1, EBoundedMapPolicy.REJECT);
        map.set("a", 1).set("a", 2);
        assert.throws(() => map.set("b", 3), RangeError);
        assert.deepStrictEqual([...map], [["a", 2]]);
        assert.strictEqual(map.delete("a"), true);
        assert.strictEqual(map.delete("a"), false);
        map.set("b", 3);
        map.clear();
        assert.strictEqual(map.size, 0);
    });

    test("supports generic object keys and map iterators", () => {
        const key = {};
        const map = new BoundedMap<object, string>(2);
        map.set(key, "value");
        assert.strictEqual(map.get(key), "value");
        assert.deepStrictEqual([...map.keys()], [key]);
        assert.deepStrictEqual([...map.values()], ["value"]);
        assert.deepStrictEqual([...map.entries()], [[key, "value"]]);
    });

    test("is a native Map and works through the Map interface", () => {
        const bounded = new BoundedMap<string, number>(2, EBoundedMapPolicy.LRU);
        const map: Map<string, number> = bounded;
        assert.ok(map instanceof Map);
        assert.strictEqual(Object.prototype.toString.call(map), "[object Map]");
        map.set("a", 1).set("b", 2);
        assert.strictEqual(Map.prototype.get.call(map, "a"), 1);

        const context = {};
        const seen: Array<[string, number]> = [];
        map.forEach(function (value, key, owner) {
            assert.strictEqual(this, context);
            assert.strictEqual(owner, bounded);
            seen.push([key, value]);
        }, context);
        assert.deepStrictEqual(seen, [["a", 1], ["b", 2]]);

        map.get("a");
        map.set("c", 3);
        assert.deepStrictEqual([...map], [["a", 1], ["c", 3]]);
        assert.deepStrictEqual([...new Map(map)], [["a", 1], ["c", 3]]);
    });
});
