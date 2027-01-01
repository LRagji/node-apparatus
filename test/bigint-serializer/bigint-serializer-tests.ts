import assert from "node:assert";
import { describe, it } from "node:test";
import { deserializeBigInt, serializeBigInt } from "../../src/index.js";

describe("BigInt serializer", () => {
    it("round-trips nested and top-level BigInts without losing precision", () => {
        const value = {
            id: 90071992547409931234567890n,
            nested: [0n, -42n, { value: 123n }],
            other: { text: "hello", number: 123, bool: false, nil: null }
        };
        assert.deepStrictEqual(deserializeBigInt(serializeBigInt(value)), value);
        assert.strictEqual(deserializeBigInt(serializeBigInt(-999n)), -999n);
    });

    it("serializes and restores BigInts in deeply nested objects and arrays", () => {
        const value = {
            account: {
                id: 900719925474099312345n,
                history: [
                    { amount: -42n, details: { balance: 0n, label: "$bigint:42" } },
                    [{ amount: 123n, label: "$string:original" }]
                ]
            }
        };
        const json = serializeBigInt(value);

        assert.deepStrictEqual(JSON.parse(json), {
            account: {
                id: "$bigint:900719925474099312345",
                history: [
                    { amount: "$bigint:-42", details: { balance: "$bigint:0", label: "$string:$bigint:42" } },
                    [{ amount: "$bigint:123", label: "$string:$string:original" }]
                ]
            }
        });
        assert.deepStrictEqual(deserializeBigInt(json), value);
    });

    it("preserves strings and object keys that resemble tags", () => {
        const value = {
            "$bigint:123": "$bigint:123",
            strings: ["$string:hello", "$string:$bigint:1", "$bigint:", "$bigint:not-a-number", ""]
        };
        assert.deepStrictEqual(deserializeBigInt(serializeBigInt(value)), value);
        assert.strictEqual(deserializeBigInt(serializeBigInt("$bigint:42")), "$bigint:42");
    });

    it("uses ordinary JSON semantics for unsupported values and toJSON", () => {
        const value = {
            missing: undefined,
            items: [undefined, NaN],
            date: new Date("2020-01-01T00:00:00.000Z")
        };
        assert.deepStrictEqual(deserializeBigInt(serializeBigInt(value)), {
            items: [null, null],
            date: "2020-01-01T00:00:00.000Z"
        });
        assert.throws(() => serializeBigInt(undefined), TypeError);
        const circular: { self?: unknown } = {};
        circular.self = circular;
        assert.throws(() => serializeBigInt(circular), TypeError);
    });

    it("rejects malformed JSON and invalid BigInt tags", () => {
        assert.throws(() => deserializeBigInt("{"), SyntaxError);
        for (const tag of ["", "01", "-0", "+1", "1.0", "1e3", " 1", "abc"]) {
            assert.throws(() => deserializeBigInt(JSON.stringify(`$bigint:${tag}`)), SyntaxError);
        }
        assert.throws(() => deserializeBigInt('{"nested":[{"value":"$bigint:01"}]}'), SyntaxError);
    });
});
