/**
 * Represents an idempotency key used to uniquely identify a request from a producer.
 */
export interface IIdempotencyKey {
    /**
     * The identifier of the producer generating the request.
     */
    producer: string;
    /**
     * The counter value representing the sequence of requests from the producer.
     */
    counter: number;
    // On server side the idea is to use Sorted Set with the counter as the score to efficiently track and deduplicate requests.
    // Use the following atomic pattern to ensure idempotency:
    //ZADD idempotency:producerA GT CH 1002 counter
    //EXPIRE idempotency:producerA 86400 (This doesn't need to be atomic, remove individual entries, only sets a TTL for the entire sorted set)
}