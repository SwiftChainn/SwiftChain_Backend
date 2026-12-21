# Soroban event feed and RPC metrics

Set `ENABLE_METRICS=true` and scrape `/metrics` or `/api/v1/metrics` with an admin bearer token. Metrics are per process. Scrape every replica. Counters restart with the process.

## Admin feed

Connect to the Socket.IO namespace `/admin/events` with handshake auth fields `token` (an unexpired admin JWT), `topic` (a configured subscription such as `escrow_funded`) and `cursor` (last fully processed ledger, default 0). Use one configured network and contract per topic per process. The poller must be running.

Each `event_feed` frame contains the topic, ledger cursor and an array of event references from MongoDB. Save the cursor after processing the whole ledger, then acknowledge with that number. Reconnect with the saved cursor. Delivery is at least once. Deduplicate on topic and cursor. A missing acknowledgement after five seconds or an incorrect cursor causes a retry on the next successful poll. Replay covers retained EventLog rows written with network and topic metadata.

The poller publishes only through its persisted checkpoint. During an RPC outage, `event_feed_status` reports `paused`. Recovery replays missed ledgers. The status flag `alert` clears when polling resumes and all subscribers have caught up. The separate indexer lag alert uses the configured ledger threshold and preserves historical records.

| Prometheus metric with label `topic` | Status field | Meaning |
| --- | --- | --- |
| `event_feed_last_emitted_offset` | `lastEmittedOffset` | Latest committed ledger containing this topic |
| `event_feed_consumer_lag` | `consumerLag` | Ledger distance to the slowest active acknowledgement, zero without subscribers |
| `event_feed_active_consumers` | `activeConsumers` | Connected subscribers |
| `event_feed_delivery_failures_total` | `deliveryFailures` | Failed reads, deliveries or acknowledgements |
| `event_feed_paused` | `paused` | Publication suspended |

## RPC budgets

`SOROBAN_RPC_MAX_IN_FLIGHT=8,4` allows eight requests on the first configured URL and four on the second. A missing entry inherits the first value. The default is eight. Each endpoint has a FIFO queue of up to `SOROBAN_RPC_QUEUE_DEPTH` callers (64 by default, zero disables waiting). The maximum wait is `SOROBAN_RPC_QUEUE_TIMEOUT_MS` (2000 by default). Overflow and timeout raise `RpcBusyError`. The poller backs off exponentially for up to 30 seconds.

The `endpoint` label uses positions in the deduplicated URL list, starting with `rpc_1`. URLs and credentials stay out of labels. `rpc_in_flight` and `rpc_queued` show current usage. `rpc_rejected_total` counts saturation and timeouts. `rpc_average_wait_seconds` averages queue time for admitted waiters.

## Contract calls

`contract_calls_total` uses `contract` (contract ID or state family), `method` (function or RPC operation), and `result` (`success` or `error`). `contract_call_retries_total` counts retries including endpoint failover. Latency includes nested provider retries. Excess contract or method labels are grouped under `other` after 128 contracts or 64 methods per contract.

For p95 use the query below. Substitute 0.50 or 0.99 for p50 or p99.

```promql
histogram_quantile(0.95, sum by (le, contract, method) (rate(contract_call_duration_seconds_bucket[5m])))
```
