const BIGINT_PREFIX = "$bigint:";
const STRING_PREFIX = "$string:";

/**
 * Serializes a JSON-compatible value, including bigint values, to JSON.
 */
export function serializeBigInt(value: unknown): string {
    const result = JSON.stringify(value, (_key, current: unknown) => {
        if (typeof current === "bigint") {
            return BIGINT_PREFIX + current.toString();
        }
        if (typeof current === "string" &&
            (current.startsWith(BIGINT_PREFIX) || current.startsWith(STRING_PREFIX))) {
            return STRING_PREFIX + current;
        }
        return current;
    });

    if (result === undefined) {
        throw new TypeError("The value cannot be serialized as JSON");
    }
    return result;
}

/**
 * Deserializes JSON produced by serializeBigInt.
 * The optional type parameter does not validate the parsed value.
 */
export function deserializeBigInt<T = unknown>(json: string): T {
    return JSON.parse(json, (_key, current: unknown) => {
        if (typeof current !== "string") {
            return current;
        }
        if (current.startsWith(STRING_PREFIX)) {
            return current.slice(STRING_PREFIX.length);
        }
        if (current.startsWith(BIGINT_PREFIX)) {
            const integer = current.slice(BIGINT_PREFIX.length);
            if (!/^(0|-[1-9]\d*|[1-9]\d*)$/.test(integer)) {
                throw new SyntaxError("Invalid bigint tag in JSON");
            }
            return BigInt(integer);
        }
        return current;
    }) as T;
}