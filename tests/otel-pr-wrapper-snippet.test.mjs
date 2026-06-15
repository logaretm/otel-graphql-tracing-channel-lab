import assert from 'node:assert/strict';
import { it } from 'node:test';
import { tracingChannel } from 'node:diagnostics_channel';
import { context, trace } from '@opentelemetry/api';

import { enablePatchedOtelContextManager } from '../src/otel-context-trace.mjs';

enablePatchedOtelContextManager();

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function createSpanRecorder() {
  const spans = [];

  function startSpan(name) {
    const parent = trace.getSpan(context.active());
    const span = {
      name,
      parent: parent?.name,
      spanContext() {
        return {
          traceId: '12345678901234567890123456789012',
          spanId: String(spans.length + 1).padStart(16, '0'),
          traceFlags: 1,
        };
      },
      end() {},
    };
    spans.push(span);
    return span;
  }

  return {
    spans,
    startSpan,
    findSpan: (name) => spans.find((span) => span.name === name),
  };
}

function subscriberWithContextManagement(config) {
  const stateSymbol = Symbol('otel-tracing-channel-subscriber-state');

  function stateFor(message) {
    message[stateSymbol] ??= {};
    return message[stateSymbol];
  }

  return {
    start(message) {
      const state = stateFor(message);
      state.context ??= context.active();

      const span = config.onStart?.(message, state.span);
      if (span) {
        state.span = span;
        state.context = trace.setSpan(state.context, span);
      }

      state.contextToken = context.attach(state.context);
    },

    end(message) {
      const state = stateFor(message);
      config.onEnd?.(message, state.span);
      if (state.contextToken) {
        context.detach(state.contextToken);
      }
    },

    asyncStart(message) {
      const state = stateFor(message);
      state.context ??= context.active();

      const span = config.onAsyncStart?.(message, state.span);
      if (span) {
        state.span = span;
        state.context = trace.setSpan(state.context, span);
      }

      state.asyncContextToken = context.attach(state.context);
    },

    asyncEnd(message) {
      const state = stateFor(message);
      config.onAsyncEnd?.(message, state.span);
      if (state.asyncContextToken) {
        context.detach(state.asyncContextToken);
      }
    },

    error(message) {
      const state = stateFor(message);
      config.onError?.(message, state.span);
    },
  };
}

function traceMixedLikeGraphql(channel, fn, message) {
  return channel.start.runStores(message, () => {
    let result;
    try {
      result = fn();
    } catch (error) {
      message.error = error;
      channel.error.publish(message);
      channel.end.publish(message);
      throw error;
    }

    if (!(result && typeof result.then === 'function')) {
      message.result = result;
      channel.end.publish(message);
      return result;
    }

    channel.end.publish(message);
    channel.asyncStart.publish(message);

    return result
      .then(
        (value) => {
          message.result = value;
          return value;
        },
        (error) => {
          message.error = error;
          channel.error.publish(message);
          throw error;
        },
      )
      .finally(() => {
        channel.asyncEnd.publish(message);
      });
  });
}

it('OTel PR wrapper does not leak sibling context with native tracePromise', async () => {
  const recorder = createSpanRecorder();
  const channel = tracingChannel('snippet:otel-pr-wrapper');

  channel.subscribe(
    subscriberWithContextManagement({
      onStart(message, span) {
        return span ?? recorder.startSpan(message.name);
      },
      onAsyncStart(message, span) {
        return span ?? recorder.startSpan(message.name);
      },
      onAsyncEnd(_message, span) {
        span?.end();
      },
    }),
  );

  const requestSpan = recorder.startSpan('request');
  await context.with(trace.setSpan(context.active(), requestSpan), async () => {
    const firstDone = deferred();

    const first = channel.tracePromise(() => firstDone.promise, {
      name: 'first',
    });

    const second = channel.tracePromise(() => Promise.resolve('second-ok'), {
      name: 'second',
    });

    firstDone.resolve('first-ok');
    await Promise.all([first, second]);
  });

  assert.equal(recorder.findSpan('first').parent, 'request');
  assert.equal(
    recorder.findSpan('second').parent,
    'request',
    'second should be a sibling of first, not a child',
  );
});

it('OTel PR wrapper leaks asyncStart context when a library publishes a mixed sync/async lifecycle', async () => {
  const recorder = createSpanRecorder();
  const channel = tracingChannel('snippet:mixed-library-wrapper');

  channel.subscribe(
    subscriberWithContextManagement({
      onStart(message, span) {
        return span ?? recorder.startSpan(message.name);
      },
      onAsyncStart(message, span) {
        return span ?? recorder.startSpan(message.name);
      },
      onAsyncEnd(_message, span) {
        span?.end();
      },
    }),
  );

  const requestSpan = recorder.startSpan('request');
  await context.with(trace.setSpan(context.active(), requestSpan), async () => {
    const firstDone = deferred();

    const first = traceMixedLikeGraphql(channel, () => firstDone.promise, {
      name: 'first',
    });

    const second = traceMixedLikeGraphql(
      channel,
      () => Promise.resolve('second-ok'),
      { name: 'second' },
    );

    firstDone.resolve('first-ok');
    await Promise.all([first, second]);
  });

  assert.equal(recorder.findSpan('first').parent, 'request');
  assert.equal(
    recorder.findSpan('second').parent,
    'request',
    'second should be a sibling of first, not a child',
  );
});
