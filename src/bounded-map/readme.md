# Bounded Map

`BoundedMap<K, V>` stores at most `capacity` entries. The capacity must be a
positive safe integer. Its optional `BoundedMapPolicy` determines what happens
when a new key is inserted into a full map:

- `FIFO` (default): evict the earliest inserted key. Updating or reading a key
  does not change its position.
- `LRU`: evict the least recently used key. Both `get` and `set` refresh an
  existing key; `has` and iteration do not.
- `REJECT`: throw a `RangeError` without changing the map. Updating an existing
  key is still allowed.

The map provides `size`, `set`, `get`, `has`, `delete`, `clear`, `keys`,
`values`, `entries`, and iteration. Iteration follows insertion order, except
that LRU accesses move the accessed entry to the end. `set` returns the map.

```typescript
import { BoundedMap, BoundedMapPolicy } from "node-apparatus";

const cache = new BoundedMap<string, number>(2, BoundedMapPolicy.LRU);
cache.set("a", 1).set("b", 2);
cache.get("a");
cache.set("c", 3); // evicts "b"
```

## Examples

- [FIFO](./examples/fifo.ts)
- [LRU](./examples/lru.ts)
- [Reject new entries](./examples/reject.ts)
