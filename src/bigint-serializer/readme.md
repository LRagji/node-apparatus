# BigInt serializer

`serializeBigInt(value)` serializes a JSON-compatible value to a JSON string,
including BigInts nested in objects and arrays. `deserializeBigInt<T>(json)`
restores BigInts from that string. It returns `unknown` by default; the
optional type parameter is a caller assertion, not runtime schema validation.

```typescript
import { deserializeBigInt, serializeBigInt } from "node-apparatus";

const value = { id: 900719925474099312345n, values: [0n, -42n] };
const json = serializeBigInt(value);
const restored = deserializeBigInt<typeof value>(json);
console.log(restored.id === value.id); // true
```

BigInts are encoded as strings containing `$bigint:` followed by a canonical
decimal integer, for example `"$bigint:-42"`. Original strings beginning with
`$bigint:` or `$string:` are escaped with a `$string:` prefix, so they round-trip
without being mistaken for tags. Object keys are unchanged. This is a custom
format: other JSON consumers see tagged strings, and `deserializeBigInt` should
only be used on data encoded in this format. Invalid BigInt tags and invalid JSON
throw `SyntaxError`.

Otherwise, normal `JSON.stringify` behavior applies: `toJSON` methods run,
unsupported object properties are omitted, unsupported array elements become
`null`, and non-finite numbers become `null`. Circular references throw, and
top-level values that JSON cannot represent, such as `undefined`, throw
`TypeError`. Classes, dates, maps, and other non-JSON types are not restored as
their original types.

A runnable example is in the [`examples`](./examples/) directory.
