import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import dc from 'node:diagnostics_channel';

import {
  execute,
  parse,
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLString,
} from 'graphql';

import {
  LabTrace,
  enablePatchedOtelContextManager,
  subscribeWithContextManagement,
} from '../src/otel-context-trace.mjs';

enablePatchedOtelContextManager();

const wait = () => new Promise((resolve) => setImmediate(resolve));

const childType = new GraphQLObjectType({
  name: 'Child',
  fields: () => ({
    syncLeaf: {
      type: GraphQLString,
      resolve: (source) => source.syncLeaf,
    },
    promiseLeaf: {
      type: GraphQLString,
      resolve: (source) => Promise.resolve(source.promiseLeaf),
    },
    asyncLeaf: {
      type: GraphQLString,
      resolve: async (source) => {
        await wait();
        return source.asyncLeaf;
      },
    },
    child: {
      type: childType,
      resolve: (source) => source.child,
    },
    promiseChild: {
      type: childType,
      resolve: (source) => Promise.resolve(source.promiseChild),
    },
    asyncChild: {
      type: childType,
      resolve: async (source) => {
        await wait();
        return source.asyncChild;
      },
    },
  }),
});

const queryType = new GraphQLObjectType({
  name: 'Query',
  fields: {
    root: {
      type: childType,
      resolve: (_source, _args, contextValue) => contextValue.root,
    },
    promiseRoot: {
      type: childType,
      resolve: (_source, _args, contextValue) => Promise.resolve(contextValue.root),
    },
    asyncRoot: {
      type: childType,
      resolve: async (_source, _args, contextValue) => {
        await wait();
        return contextValue.root;
      },
    },
    asyncFail: {
      type: GraphQLString,
      resolve: async () => {
        await wait();
        throw new Error('resolver exploded');
      },
    },
  },
});

const schema = new GraphQLSchema({ query: queryType });

const root = {
  syncLeaf: 'sync-0',
  promiseLeaf: 'promise-0',
  asyncLeaf: 'async-0',
  child: {
    syncLeaf: 'sync-1',
    promiseLeaf: 'promise-1',
    asyncLeaf: 'async-1',
    child: {
      syncLeaf: 'sync-2',
      promiseLeaf: 'promise-2',
      asyncLeaf: 'async-2',
    },
    promiseChild: {
      syncLeaf: 'sync-promise-child',
      promiseLeaf: 'promise-promise-child',
      asyncLeaf: 'async-promise-child',
    },
    asyncChild: {
      syncLeaf: 'sync-async-child',
      promiseLeaf: 'promise-async-child',
      asyncLeaf: 'async-async-child',
    },
  },
};

function subscribeToGraphql(trace, options = {}) {
  const unsubscribers = [
    subscribeWithContextManagement(
      dc.tracingChannel('graphql:execute'),
      trace,
      {
        name: 'graphql:execute',
        startSpanName: (message) =>
          `execute ${message.operationType ?? 'unknown'} ${
            message.operationName ?? 'anonymous'
          }`,
        endSpanOnSyncEnd: false,
        ...options,
      },
    ),
    subscribeWithContextManagement(
      dc.tracingChannel('graphql:execute:rootSelectionSet'),
      trace,
      {
        name: 'graphql:execute:rootSelectionSet',
        startSpanName: (message) =>
          `rootSelectionSet ${message.operationType ?? 'unknown'} ${
            message.operationName ?? 'anonymous'
          }`,
        endSpanOnSyncEnd: false,
        ...options,
      },
    ),
    subscribeWithContextManagement(
      dc.tracingChannel('graphql:resolve'),
      trace,
      {
        name: 'graphql:resolve',
        startSpanName: (message) => `resolve ${message.fieldPath}`,
        ...options,
      },
    ),
  ];

  return () => {
    for (const unsubscribe of unsubscribers.reverse()) {
      unsubscribe();
    }
  };
}

describe('GraphQL TracingChannel with patched OTel context attach/detach', () => {
  it('builds a trace for a deeply nested query with sync, async, and returned-promise resolvers', async () => {
    const trace = new LabTrace();
    const unsubscribe = subscribeToGraphql(trace);

    try {
      await trace.runWithSpan('app request', async () => {
        const result = await execute({
          schema,
          document: parse(`
            query DeeplyNested {
              root {
                syncLeaf
                promiseLeaf
                asyncLeaf
                child {
                  syncLeaf
                  promiseLeaf
                  asyncLeaf
                  child {
                    syncLeaf
                    promiseLeaf
                    asyncLeaf
                  }
                  promiseChild {
                    syncLeaf
                    promiseLeaf
                    asyncLeaf
                  }
                  asyncChild {
                    syncLeaf
                    promiseLeaf
                    asyncLeaf
                  }
                }
              }
              promiseRoot {
                syncLeaf
                promiseLeaf
                asyncLeaf
              }
              asyncRoot {
                syncLeaf
                promiseLeaf
                asyncLeaf
              }
            }
          `),
          contextValue: { root },
        });

        assert.equal(result.errors, undefined);
      });

      const names = trace.spanNames();
      assert(names.includes('execute query DeeplyNested'));
      assert(names.includes('rootSelectionSet query DeeplyNested'));
      assert(names.includes('resolve root.child.promiseChild.asyncLeaf'));
      assert(names.includes('resolve promiseRoot.promiseLeaf'));
      assert(names.includes('resolve asyncRoot.asyncLeaf'));

      const executeSpan = trace.findSpan('execute query DeeplyNested');
      const rootSelectionSetSpan = trace.findSpan(
        'rootSelectionSet query DeeplyNested',
      );
      assert.equal(trace.parentOf(executeSpan).name, 'app request');
      assert.equal(trace.parentOf(rootSelectionSetSpan).name, executeSpan.name);

      const leafSpan = trace.findSpan('resolve root.child.promiseChild.asyncLeaf');
      assert.equal(trace.parentOf(leafSpan).name, rootSelectionSetSpan.name);

      assert(
        trace.events.some(
          (event) =>
            event.channel === 'graphql:resolve:asyncStart' &&
            event.fieldPath === 'root.child.promiseChild.asyncLeaf',
        ),
      );
    } finally {
      unsubscribe();
    }
  });

  it('survives detaching on end, error, and asyncEnd for a rejected async resolver', async () => {
    const trace = new LabTrace();
    const unsubscribe = subscribeToGraphql(trace, {
      detachOnError: true,
      detachOnAsyncEnd: true,
      detachOnEnd: true,
    });

    try {
      await trace.runWithSpan('app request', async () => {
        const result = await execute({
          schema,
          document: parse('{ asyncFail }'),
        });

        assert.equal(result.data.asyncFail, null);
        assert.match(result.errors[0].message, /resolver exploded/);
        assert.equal(trace.activeSpan().name, 'app request');
      });

      const failingSpan = trace.findSpan('resolve asyncFail');
      assert(failingSpan.error instanceof Error);
      assert.equal(failingSpan.error.message, 'resolver exploded');
      assert.equal(failingSpan.ended, true);

      assert.deepEqual(
        trace.events
          .filter((event) => event.fieldPath === 'asyncFail')
          .map((event) => event.channel),
        [
          'graphql:resolve:start',
          'graphql:resolve:end',
          'graphql:resolve:asyncStart',
          'graphql:resolve:error',
          'graphql:resolve:asyncEnd',
        ],
      );

      assert(
        trace.detachLog.some(
          (entry) =>
            entry.channel === 'graphql:resolve:error' &&
            entry.tokenName === 'asyncContextToken',
        ),
      );
      assert(
        trace.detachLog.some(
          (entry) =>
            entry.channel === 'graphql:resolve:asyncEnd' &&
            entry.tokenName === 'asyncContextToken',
        ),
      );
    } finally {
      unsubscribe();
    }
  });
});
