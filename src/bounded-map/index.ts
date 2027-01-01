export enum BoundedMapPolicy {
    FIFO = "FIFO",
    LRU = "LRU",
    REJECT = "REJECT"
}

/**
 * A map with a fixed maximum number of entries.
 */
export class BoundedMap<K, V> {
    private readonly map = new Map<K, V>();

    constructor(
        public readonly capacity: number,
        public readonly policy: BoundedMapPolicy = BoundedMapPolicy.FIFO
    ) {
        if (!Number.isSafeInteger(capacity) || capacity <= 0) {
            throw new RangeError("Capacity must be a positive safe integer");
        }
        if (!Object.values(BoundedMapPolicy).includes(policy)) {
            throw new RangeError("Invalid bounded map policy");
        }
    }

    public get size(): number {
        return this.map.size;
    }

    public set(key: K, value: V): this {
        if (this.map.has(key)) {
            if (this.policy === BoundedMapPolicy.LRU) {
                this.map.delete(key);
            }
        } else if (this.map.size === this.capacity) {
            if (this.policy === BoundedMapPolicy.REJECT) {
                throw new RangeError("Bounded map is full");
            }
            const oldest = this.map.keys().next();
            if (!oldest.done) {
                this.map.delete(oldest.value);
            }
        }
        this.map.set(key, value);
        return this;
    }

    public get(key: K): V | undefined {
        const value = this.map.get(key);
        if (this.policy === BoundedMapPolicy.LRU && this.map.has(key)) {
            this.map.delete(key);
            this.map.set(key, value);
        }
        return value;
    }

    public has(key: K): boolean {
        return this.map.has(key);
    }

    public delete(key: K): boolean {
        return this.map.delete(key);
    }

    public clear(): void {
        this.map.clear();
    }

    public keys() {
        return this.map.keys();
    }

    public values() {
        return this.map.values();
    }

    public entries() {
        return this.map.entries();
    }

    public [Symbol.iterator]() {
        return this.entries();
    }
}
