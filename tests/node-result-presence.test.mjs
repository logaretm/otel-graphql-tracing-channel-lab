import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { tracingChannel } from 'node:diagnostics_channel';

async function collectEndEvents(name, fn) {
  const channel = tracingChannel(`result-presence:${name}`);
  const events = [];
  const subscriber = {
    end(message) {
      events.push(snapshot('end', message));
    },
    asyncEnd(message) {
      events.push(snapshot('asyncEnd', message));
    },
  };

  channel.subscribe(subscriber);
  try {
    await fn(channel);
  } finally {
    channel.unsubscribe(subscriber);
  }
  return events;
}

function snapshot(event, message) {
  return {
    event,
    hasResult: Object.hasOwn(message, 'result'),
    result: message.result,
    hasError: Object.hasOwn(message, 'error'),
  };
}

describe('native trace result presence', () => {
  it('distinguishes sync terminal end from async pre-settlement end', async () => {
    const cases = [
      {
        name: 'sync undefined',
        run: (channel) => channel.traceSync(() => undefined, {}),
        expected: [{ event: 'end', hasResult: true, result: undefined }],
      },
      {
        name: 'sync null',
        run: (channel) => channel.traceSync(() => null, {}),
        expected: [{ event: 'end', hasResult: true, result: null }],
      },
      {
        name: 'async undefined',
        run: (channel) => channel.tracePromise(async () => undefined, {}),
        expected: [
          { event: 'end', hasResult: false, result: undefined },
          { event: 'asyncEnd', hasResult: true, result: undefined },
        ],
      },
      {
        name: 'async null',
        run: (channel) => channel.tracePromise(async () => null, {}),
        expected: [
          { event: 'end', hasResult: false, result: undefined },
          { event: 'asyncEnd', hasResult: true, result: null },
        ],
      },
      {
        name: 'async value',
        run: (channel) => channel.tracePromise(async () => 'value', {}),
        expected: [
          { event: 'end', hasResult: false, result: undefined },
          { event: 'asyncEnd', hasResult: true, result: 'value' },
        ],
      },
    ];

    for (const testCase of cases) {
      const events = await collectEndEvents(testCase.name, testCase.run);
      assert.deepEqual(
        events.map(({ event, hasResult, result }) => ({
          event,
          hasResult,
          result,
        })),
        testCase.expected,
        testCase.name,
      );
    }
  });
});

