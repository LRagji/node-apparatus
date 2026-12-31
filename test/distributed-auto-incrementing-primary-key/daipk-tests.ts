import assert from 'node:assert';
import { DistributedAutoIncrementingPrimaryKey } from '../../src';
import { IRedisClientPool, ISubscriptionHandlers } from "redis-abstraction";
import { afterEach, beforeEach, describe, it } from 'node:test';
import { stub, createSandbox, match } from 'sinon';

class MockRedisClientPool implements IRedisClientPool {

    initialize(): Promise<void> {
        return Promise.resolve();
    }
    subscribe(_token: string, _channels: string[], _handlers: ISubscriptionHandlers): Promise<void> {
        return Promise.resolve();
    }
    unsubscribe(_token: string): Promise<void> {
        return Promise.resolve();
    }
    [Symbol.asyncDispose](): Promise<void> {
        return Promise.resolve();
    }
    acquire(token: string): Promise<void> {
        throw new Error(`acquire Method not mocked for args: ${token}`);
    }
    release(token: string): Promise<void> {
        throw new Error(`release Method not mocked for args: ${token}`);
    }
    shutdown(): Promise<void> {
        throw new Error(`shutdown Method not mocked`);
    }
    run(token: string, commandArgs: string[]): Promise<any> {
        throw new Error(`run Method not mocked for args: ${token}, ${commandArgs}`);
    }
    pipeline(token: string, commands: string[][], transaction: boolean): Promise<any> {
        throw new Error(`pipeline Method not mocked for args: ${token}, ${commands}, ${transaction}`);
    }
    script(token: string, filePath: string, keys: string[], args: string[]): Promise<any> {
        throw new Error(`script Method not mocked for args: ${token}, ${filePath}, ${keys}, ${args}`);
    }
    generateUniqueToken(prefix: string): string {
        throw new Error(`generateUniqueToken Method not mocked for args: ${prefix}`);
    }

}

describe('DistributedAutoIncrementingPrimaryKey', () => {

    const sandbox = createSandbox();

    afterEach(() => {
        sandbox.restore();
        sandbox.reset();
    });

    it('should insert keys correctly when no refurbished ids exists', async () => {
        const mockRedis = new MockRedisClientPool();
        const target = new DistributedAutoIncrementingPrimaryKey(mockRedis, 'test-dictionary');
        const insertToken = 'unique-insert-token';
        const fetchUniqueIdsToken = 'unique-fetchUniqueIds-token';

        const redisAcquireMock = stub(mockRedis, "acquire");
        redisAcquireMock.withArgs(match(insertToken)).resolves();
        redisAcquireMock.withArgs(match(fetchUniqueIdsToken)).resolves();
        redisAcquireMock.callThrough();

        const redisReleaseMock = stub(mockRedis, "release")
        redisReleaseMock.withArgs(insertToken).resolves();
        redisReleaseMock.withArgs(fetchUniqueIdsToken).resolves();
        redisReleaseMock.callThrough();

        const redisGenerateTokenMock = stub(mockRedis, "generateUniqueToken");
        redisGenerateTokenMock.withArgs(`${target.identity}insert`).returns(insertToken);
        redisGenerateTokenMock.withArgs(`${target.identity}fetchUniqueIds`).returns(fetchUniqueIdsToken);
        redisGenerateTokenMock.callThrough();

        const redisRunMock = stub(mockRedis, "run");
        redisRunMock.withArgs(match(fetchUniqueIdsToken), match.array.contains(['hmget'])).resolves([null, null]);
        redisRunMock.withArgs(match(insertToken), match.array.contains(['lpop'])).resolves([]);
        redisRunMock.withArgs(match(insertToken), match.array.contains(['bitfield'])).resolves([0, 2]);
        redisRunMock.callThrough();

        const redisPipelineMock = stub(mockRedis, "pipeline");
        redisPipelineMock.withArgs(match(insertToken), match.any, false).resolves([1, 1]);
        redisPipelineMock.callThrough();

        const result = await target.insert(['PK1', 'PK2']);
        assert.strictEqual(result.inserted.size, 2);
        assert.strictEqual(result.overflow.length, 0);
        assert.strictEqual(result.inserted.get('PK1'), 'test-dictionary-0');
        assert.strictEqual(result.inserted.get('PK2'), 'test-dictionary-1');

        assert.ok(redisAcquireMock.calledTwice);
        assert.ok(redisReleaseMock.calledTwice);
        assert.ok(redisGenerateTokenMock.calledTwice);
        assert.ok(redisRunMock.calledThrice);
        assert.ok(redisPipelineMock.calledOnce);
        assert.deepStrictEqual(redisRunMock.firstCall.args[1], ['hmget', 'test-dictionary-map', 'PK1', 'PK2']);
        assert.deepStrictEqual(redisRunMock.secondCall.args[1], ['lpop', 'test-dictionary-refurbished', '2']);
        assert.deepStrictEqual(redisRunMock.thirdCall.args[1], ['bitfield', 'test-dictionary-ctr', 'get', target.maxCapacity, '0', 'overflow', 'sat', 'incrby', target.maxCapacity, '0', '2']);
        assert.deepStrictEqual(redisPipelineMock.firstCall.args[1], [
            ['hsetnx', 'test-dictionary-map', 'PK1', 'test-dictionary-0'],
            ['hsetnx', 'test-dictionary-map', 'PK2', 'test-dictionary-1']
        ]);
    });

    it('should fetchUniqueIds correctly when keys exists', async () => {
        const mockRedis = new MockRedisClientPool();
        const target = new DistributedAutoIncrementingPrimaryKey(mockRedis, 'test-dictionary');
        const fetchUniqueIdsToken = 'unique-fetchUniqueIds-token';

        const redisAcquireMock = stub(mockRedis, "acquire");
        redisAcquireMock.withArgs(match(fetchUniqueIdsToken)).resolves();
        redisAcquireMock.callThrough();

        const redisReleaseMock = stub(mockRedis, "release")
        redisReleaseMock.withArgs(fetchUniqueIdsToken).resolves();
        redisReleaseMock.callThrough();

        const redisGenerateTokenMock = stub(mockRedis, "generateUniqueToken");
        redisGenerateTokenMock.withArgs(`${target.identity}fetchUniqueIds`).returns(fetchUniqueIdsToken);
        redisGenerateTokenMock.callThrough();

        const redisRunMock = stub(mockRedis, "run");
        redisRunMock.withArgs(match(fetchUniqueIdsToken), match.array.contains(['hmget'])).resolves(['test-dictionary-0', 'test-dictionary-1']);
        redisRunMock.callThrough();

        const result = await target.fetchUniqueIds(['PK1', 'PK2']);
        assert.strictEqual(result.found.size, 2);
        assert.strictEqual(result.notFound.length, 0);
        assert.strictEqual(result.found.get('PK1'), 'test-dictionary-0');
        assert.strictEqual(result.found.get('PK2'), 'test-dictionary-1');

        assert.ok(redisAcquireMock.calledOnce);
        assert.ok(redisReleaseMock.calledOnce);
        assert.ok(redisGenerateTokenMock.calledOnce);
        assert.ok(redisRunMock.calledOnce);
        assert.deepStrictEqual(redisRunMock.firstCall.args[1],
            ['hmget', 'test-dictionary-map', 'PK1', 'PK2']);
    });

});