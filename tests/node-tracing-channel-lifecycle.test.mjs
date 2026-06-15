import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import dc from 'node:diagnostics_channel';
import { context, createContextKey, trace as otelTrace } from '@opentelemetry/api';
import { tracingChannel as awadTracingChannel } from 'otel-tracing-channel';

import {
  LabTrace,
  enablePatchedOtelContextManager,
  subscribeWithContextManagement,
} from '../src/otel-context-trace.mjs';

enablePatchedOtelContextManager();

const manualSpanKey = createContextKey('manual lab span');

function createSpanRecorder() {
  const spans = [];

  function activeSpan() {
    return otelTrace.getSpan(context.active()) ?? context.active().getValue(manualSpanKey);
  }

  function createSpan(name) {
    const span = {
      name,
      parent: activeSpan()?.name,
      ended: false,
      spanContext() {
        const id = String(spans.length + 1).padStart(16, '0');
        return {
          traceId: '12345678901234567890123456789012',
          spanId: id,
          traceFlags: 1,
        };
      },
      end() {
        this.ended = true;
      },
      recordException() {},
      setStatus() {},
    };
    spans.push(span);
    return span;
  }

  async function runWithSpan(name, fn) {
    const span = createSpan(name);
    const ctx = context.active().setValue(manualSpanKey, span);
    return context.with(ctx, fn);
  }

  return {
    spans,
    activeSpan,
    createSpan,
    runWithSpan,
    findSpan(name) {
      return spans.find((span) => span.name === name);
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('raw Node TracingChannel lifecycle probes', () => {
  it('does not emit asyncStart without start through tracePromise', async () => {
    const trace = new LabTrace();
    const channel = dc.tracingChannel('lab:raw-trace-promise');
    const unsubscribe = subscribeWithContextManagement(channel, trace, {
      name: 'lab:raw-trace-promise',
      startSpanName: () => 'raw tracePromise',
    });

    try {
      await trace.runWithSpan('app request', async () => {
        await channel.tracePromise(async () => 'ok', { fieldPath: 'raw' });
      });
    } finally {
      unsubscribe();
    }

    assert.deepEqual(
      trace.events.map((event) => event.channel),
      [
        'lab:raw-trace-promise:start',
        'lab:raw-trace-promise:end',
        'lab:raw-trace-promise:asyncStart',
        'lab:raw-trace-promise:asyncEnd',
      ],
    );
  });

  it('handles synthetic asyncStart without start in the subscriber helper', async () => {
    const trace = new LabTrace();
    const channel = dc.tracingChannel('lab:synthetic-async-start');
    const unsubscribe = subscribeWithContextManagement(channel, trace, {
      name: 'lab:synthetic-async-start',
      startSpanName: () => 'synthetic asyncStart-only',
    });

    try {
      await trace.runWithSpan('app request', async () => {
        const message = { fieldPath: 'synthetic' };
        channel.asyncStart.publish(message);
        channel.asyncEnd.publish({ ...message, result: 'ok' });
        assert.equal(trace.activeSpan().name, 'app request');
      });
    } finally {
      unsubscribe();
    }

    const syntheticSpan = trace.findSpan('synthetic asyncStart-only');
    assert.equal(trace.parentOf(syntheticSpan).name, 'app request');
    assert.equal(syntheticSpan.ended, true);
  });

  it('reproduces sibling async context leakage without GraphQL', async () => {
    const trace = new LabTrace();
    const channel = dc.tracingChannel('lab:sibling-async-leak');
    const unsubscribe = subscribeWithContextManagement(channel, trace, {
      name: 'lab:sibling-async-leak',
      startSpanName: (message) => `op ${message.fieldPath}`,
    });

    try {
      await trace.runWithSpan('app request', async () => {
        const first = { fieldPath: 'first' };
        const second = { fieldPath: 'second' };

        channel.start.publish(first);
        channel.end.publish(first);
        channel.asyncStart.publish(first);

        channel.start.publish(second);
        channel.end.publish(second);
        channel.asyncStart.publish(second);

        channel.asyncEnd.publish({ ...second, result: 'second-ok' });
        channel.asyncEnd.publish({ ...first, result: 'first-ok' });
      });
    } finally {
      unsubscribe();
    }

    const firstSpan = trace.findSpan('op first');
    const secondSpan = trace.findSpan('op second');

    assert.equal(trace.parentOf(firstSpan).name, 'app request');
    assert.equal(
      trace.parentOf(secondSpan).name,
      'app request',
      'second sibling should not be parented to the first sibling async span',
    );
  });

  it('does not leak sibling async context with logaretm/otel-tracing-channel', async () => {
    const recorder = createSpanRecorder();
    const channel = awadTracingChannel('lab:awad-sibling-overlap', (message) =>
      recorder.createSpan(`op ${message.fieldPath}`),
    );

    const ended = [];
    channel.subscribe({
      end(message) {
        message.span?.end();
        ended.push(message.fieldPath);
      },
    });

    await recorder.runWithSpan('app request', async () => {
      const first = deferred();
      const second = deferred();

      const firstPromise = channel.native.tracePromise(
        () => first.promise,
        { fieldPath: 'first' },
      );
      const secondPromise = channel.native.tracePromise(
        () => second.promise,
        { fieldPath: 'second' },
      );

      second.resolve('second-ok');
      first.resolve('first-ok');

      await Promise.all([firstPromise, secondPromise]);
    });

    assert.equal(recorder.findSpan('op first').parent, 'app request');
    assert.equal(recorder.findSpan('op second').parent, 'app request');
    assert.deepEqual(ended.sort(), ['first', 'second']);
  });
});
