export enum EBoundedMapPolicy {
    FIFO = "FIFO",
    LRU = "LRU",
    REJECT = "REJECT"
}

/**
 * A map with a fixed maximum number of entries.
 */
export class BoundedMap<K, V> extends Map<K, V> {
    constructor(
        public readonly capacity: number,
        public readonly policy: EBoundedMapPolicy = EBoundedMapPolicy.FIFO
    ) {
        super();
        if (!Number.isSafeInteger(capacity) || capacity <= 0) {
            throw new RangeError("Capacity must be a positive safe integer");
        }
        if (!Object.values(EBoundedMapPolicy).includes(policy)) {
            throw new RangeError("Invalid bounded map policy");
        }
    }

    public set(key: K, value: V): this {
        if (super.has(key)) {
            if (this.policy === EBoundedMapPolicy.LRU) {
                super.delete(key);
            }
        } else if (this.size === this.capacity) {
            if (this.policy === EBoundedMapPolicy.REJECT) {
                throw new RangeError("Bounded map is full");
            }
            const oldest = super.keys().next();
            if (!oldest.done) {
                super.delete(oldest.value);
            }
        }
        super.set(key, value);
        return this;
    }

    public get(key: K): V | undefined {
        const value = super.get(key);
        if (this.policy === EBoundedMapPolicy.LRU && super.has(key)) {
            super.delete(key);
            super.set(key, value);
        }
        return value;
    }
}
