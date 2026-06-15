import { context, createContextKey } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';

const activeLabSpanKey = createContextKey('otel-tracing-channel-lab active span');

let managerEnabled = false;
let nextSpanId = 1;

export class LabTrace {
  spans = [];
  events = [];
  detachLog = [];

  startSpan(name, attributes = {}) {
    const parent = this.activeSpan();
    const span = {
      id: nextSpanId++,
      parentId: parent?.id,
      name,
      attributes,
      events: [],
      ended: false,
      error: undefined,
    };
    this.spans.push(span);
    return span;
  }

  activeSpan() {
    return context.active().getValue(activeLabSpanKey);
  }

  setSpan(ctx, span) {
    return ctx.setValue(activeLabSpanKey, span);
  }

  runWithSpan(name, fn) {
    const span = this.startSpan(name);
    return context.with(this.setSpan(context.active(), span), async () => {
      try {
        return await fn(span);
      } finally {
        span.ended = true;
      }
    });
  }

  record(channel, message) {
    this.events.push({
      channel,
      fieldPath: message.fieldPath,
      operationName: message.operationName,
      activeSpan: this.activeSpan()?.name,
    });
  }

  recordDetach(channel, tokenName) {
    this.detachLog.push({
      channel,
      tokenName,
      activeSpan: this.activeSpan()?.name,
    });
  }

  spanNames() {
    return this.spans.map((span) => span.name);
  }

  findSpan(name) {
    return this.spans.find((span) => span.name === name);
  }

  parentOf(span) {
    return this.spans.find((candidate) => candidate.id === span.parentId);
  }
}

export function enablePatchedOtelContextManager() {
  if (typeof context.attach !== 'function') {
    throw new Error('Patched @opentelemetry/api context.attach() is missing');
  }
  if (typeof context.detach !== 'function') {
    throw new Error('Patched @opentelemetry/api context.detach() is missing');
  }
  if (!managerEnabled) {
    context.setGlobalContextManager(
      new AsyncLocalStorageContextManager().enable(),
    );
    managerEnabled = true;
  }
}

export function subscribeWithContextManagement(
  channel,
  trace,
  {
    name,
    startSpanName,
    detachOnError = false,
    detachOnAsyncEnd = true,
    detachOnEnd = true,
    endSpanOnAsyncEnd = true,
    endSpanOnSyncEnd = true,
  },
) {
  const stateSymbol = Symbol(`${name} tracing channel state`);

  function getState(message) {
    message[stateSymbol] ??= {};
    return message[stateSymbol];
  }

  function maybeStartSpan(state, message) {
    if (state.span === undefined) {
      state.span = trace.startSpan(startSpanName(message), {
        channel: name,
        fieldPath: message.fieldPath,
        operationName: message.operationName,
      });
    }
    if (state.context === undefined) {
      state.context = trace.setSpan(context.active(), state.span);
    }
    return state.span;
  }

  function detach(state, tokenName, eventName) {
    const token = state[tokenName];
    if (token !== undefined) {
      trace.recordDetach(eventName, tokenName);
      context.detach(token);
    }
  }

  const subscriber = {
    start(message) {
      trace.record(`${name}:start`, message);
      const state = getState(message);
      maybeStartSpan(state, message);
      state.contextToken = context.attach(state.context);
    },
    end(message) {
      trace.record(`${name}:end`, message);
      const state = getState(message);
      if (endSpanOnSyncEnd && Object.hasOwn(message, 'result')) {
        state.span.ended = true;
      }
      if (detachOnEnd) {
        detach(state, 'contextToken', `${name}:end`);
      }
    },
    asyncStart(message) {
      trace.record(`${name}:asyncStart`, message);
      const state = getState(message);
      maybeStartSpan(state, message);
      state.asyncContextToken = context.attach(state.context);
    },
    asyncEnd(message) {
      trace.record(`${name}:asyncEnd`, message);
      const state = getState(message);
      if (endSpanOnAsyncEnd) {
        state.span.ended = true;
      }
      if (detachOnAsyncEnd) {
        detach(state, 'asyncContextToken', `${name}:asyncEnd`);
      }
    },
    error(message) {
      trace.record(`${name}:error`, message);
      const state = getState(message);
      maybeStartSpan(state, message);
      state.span.error = message.error;
      if (detachOnError) {
        detach(state, 'asyncContextToken', `${name}:error`);
        detach(state, 'contextToken', `${name}:error`);
      }
    },
  };

  channel.subscribe(subscriber);
  return () => channel.unsubscribe(subscriber);
}

