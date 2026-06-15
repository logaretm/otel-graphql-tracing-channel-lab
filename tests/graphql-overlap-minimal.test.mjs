import assert from 'node:assert/strict';
import { it } from 'node:test';
import { tracingChannel } from 'node:diagnostics_channel';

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

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

it('GraphQL 17 RC sibling async resolvers are mis-parented by the OTel PR wrapper', async () => {
  const trace = new LabTrace();
  const resolveChannel = tracingChannel('graphql:resolve');
  const unsubscribe = subscribeWithContextManagement(resolveChannel, trace, {
    name: 'graphql:resolve',
    startSpanName: (message) => `resolve ${message.fieldPath}`,
  });

  const firstDone = deferred();
  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: 'Query',
      fields: {
        first: {
          type: GraphQLString,
          resolve: () => firstDone.promise,
        },
        second: {
          type: GraphQLString,
          resolve: () => Promise.resolve('second'),
        },
      },
    }),
  });

  try {
    await trace.runWithSpan('request', async () => {
      const execution = execute({
        schema,
        document: parse('{ first second }'),
      });

      firstDone.resolve('first');
      const result = await execution;
      assert.equal(result.errors, undefined);
      assert.equal(result.data.first, 'first');
      assert.equal(result.data.second, 'second');
    });

    assert.equal(trace.parentOf(trace.findSpan('resolve first')).name, 'request');
    assert.equal(
      trace.parentOf(trace.findSpan('resolve second')).name,
      'request',
      'second should be a sibling of first, not a child',
    );
  } finally {
    unsubscribe();
  }
});
