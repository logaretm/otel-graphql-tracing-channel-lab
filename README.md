# OTel GraphQL TracingChannel Lab

This repo stress-tests the OpenTelemetry `context.attach()` / `context.detach()`
prototype from [`open-telemetry/opentelemetry-js#6387`](https://github.com/open-telemetry/opentelemetry-js/pull/6387)
against `graphql@17.0.0-rc.0`, which ships Node.js `TracingChannel`
observability events.

It intentionally keeps the span exporter tiny. The thing under test is the OTel
context API and the async-hooks context manager from the PR branch.

## Setup

```sh
npm run bootstrap
```

`bootstrap` clones and builds the PR branch into `vendor/opentelemetry-js`, then
installs `@opentelemetry/api` and `@opentelemetry/context-async-hooks` from that
local checkout.

## Run

```sh
npm test
```

The tests cover:

- A minimal GraphQL query with overlapping sibling async resolvers.
- A deeply nested GraphQL query with sync, `async`, and returned-promise resolvers.
- Async resolver rejection where `end`, `error`, and `asyncEnd` are emitted.
- A raw Node `TracingChannel` script that checks whether `asyncStart` can happen
  without `start` through public `tracePromise`.
- Native Node `result` own-property presence on `end` vs `asyncEnd`.

## Current Findings

Native Node terminal detection behaves as expected:

```sh
npm run test:node-result
```

`end` has an own `result` property for sync operations, even when the result is
`undefined` or `null`. For async operations, `end` has no own `result`, while
`asyncEnd` has one.

The smallest GraphQL + OTel PR wrapper repro currently fails:

```sh
npm run test:graphql:minimal
```

Failure:

```txt
second should be a sibling of first, not a child

actual:   resolve first
expected: request
```

The minimal query is:

```graphql
{
  first
  second
}
```

`first` returns a pending promise while `second` starts. With the OTel PR wrapper
attaching context on `asyncStart`, `second` becomes a child of `first`.

The broader raw Node lifecycle probes show the same distinction:

```sh
npm run test:raw
```

Native `tracePromise()` does not leak sibling context, but a GraphQL-style
manual mixed sync/async lifecycle does if a subscriber treats
`asyncStart -> asyncEnd` as a long-lived ambient context scope.

The deeper GraphQL probe is still available:

```sh
npm run test:graphql
```

The same sibling-overlap shape passes with `logaretm/otel-tracing-channel`:

```sh
npm run test:awad
```

That test starts two overlapping `tracePromise()` operations and verifies both
operation spans are parented to `app request`, not to each other.
