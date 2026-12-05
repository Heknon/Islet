import { BYTES_BUCKETS, createMetrics, SECONDS_BUCKETS, type Metrics } from "@islet/telemetry/metrics";
import { withoutTracing } from "@islet/telemetry";
import { probe, type Db } from "./db.ts";

/** How long one gauge refresh may wait on Postgres. */
const GAUGE_QUERY_TIMEOUT_MS = 2000;

/** HTTP status as a class (`2xx`): bounded, unlike the status itself across every app behind the gateway. */
export const statusClass = (status: number) => `${Math.floor(status / 100)}xx`;

/**
 * The broker's metrics, served on the metrics listener (`telemetry.metrics.listen`) and pushed over OTLP
 * when OTEL_EXPORTER_OTLP_ENDPOINT is set. Labels are bounded values only (route template, method,
 * provider, state, code); never a user, an environment id, an address or a name.
 */
export function brokerMetrics(options: { env?: NodeJS.ProcessEnv; db: Db }) {
  const metrics = createMetrics({ service: "islet-broker", ...(options.env ? { env: options.env } : {}) });
  const m = {
    metrics,
    httpDuration: metrics.histogram("islet_http_request_duration_seconds", "API request latency by route template, method, status class and error code", { unit: "s", buckets: SECONDS_BUCKETS }),
    providerDuration: metrics.histogram("islet_provider_request_duration_seconds", "Provider call latency by provider, verb and error code", { unit: "s", buckets: SECONDS_BUCKETS }),
    readyTime: metrics.histogram("islet_environment_ready_seconds", "Time from a create or start until the environment is first seen ready", { unit: "s", buckets: SECONDS_BUCKETS }),
    recoveryAttempts: metrics.counter("islet_recovery_attempts", "Recovery restarts by the problem that took the environment down, and the result"),
    reaperActions: metrics.counter("islet_reaper_actions", "What the reaper did: idle stops, TTL deletes, pruned environments and snapshots, released zones"),
    snapshotBytes: metrics.histogram("islet_snapshot_size_bytes", "Size of each stored snapshot, by reason", { unit: "By", buckets: BYTES_BUCKETS }),
    snapshotDuration: metrics.histogram("islet_snapshot_store_duration_seconds", "Time to receive and store a snapshot, by reason and result", { unit: "s", buckets: SECONDS_BUCKETS }),
    approvalWait: metrics.histogram("islet_zone_approval_wait_seconds", "Time from a zone request needing approval until it is decided or expires", { unit: "s", buckets: SECONDS_BUCKETS }),
    auditDropped: metrics.counter("islet_audit_dropped", "Audit entries the HTTP sink dropped because its queue was full"),
    capabilityDrift: metrics.counter("islet_capability_drift", "A provider answered unsupported for a capability its probe said worked, by provider (user-defined ones count as `user`) and capability (the `kind` label)"),
    identityTokens: metrics.counter("islet_identity_tokens", "Workload identity tokens issued to environments (no labels: audiences are what people chose)"),
    moves: metrics.counter("islet_moves", "Moves between providers by result (ok, or the error code)"),
    forks: metrics.counter("islet_forks", "Fork attempts by method (volume-clone, volume-snapshot, light) and result (ok, unsupported, or the error code)"),
    webhookDeliveries: metrics.counter("islet_webhook_deliveries", "Webhook delivery attempts by result (delivered, retrying, failed) and reason (status, refused, no-answer, timeout)"),
    // Cost (phase 7): counts only, by bounded labels. No amount is ever a metric: an amount tied to a person is personal.
    budgetAlerts: metrics.counter("islet_budget_alerts", "Budget thresholds passed, by budget kind (user, org, template) and level (warning, exceeded)"),
    estimates: metrics.counter("islet_estimates", "Environments priced, by the pricing source that answered (live, bundled, ratecard, none)"),
    costSyncs: metrics.counter("islet_cost_syncs", "Billed-cost syncs by billing source kind and result"),
    agentCallDuration: metrics.histogram("islet_agent_call_duration_seconds", "Agent calls from queueing to the agent's answer, by verb and outcome (ok or the error code)", { unit: "s", buckets: SECONDS_BUCKETS }),
    forkDuration: metrics.histogram("islet_fork_duration_seconds", "Time for a fork's create to be accepted, by the method that made it", { unit: "s", buckets: SECONDS_BUCKETS }),
    /** Re-reads the row counts the gauges report: on a timer, never on a scrape, untraced, and never two at once. */
    refresh: () => {
      refreshing ??= read().finally(() => (refreshing = undefined));
      return refreshing;
    },
  };
  let refreshing: Promise<void> | undefined;
  const read = async () => {
    const rows = <R extends Record<string, unknown>>(text: string) => withoutTracing(() => probe<R>(options.db, text, GAUGE_QUERY_TIMEOUT_MS)).then((result) => result.rows);
    // One query after the other, so a refresh holds at most one probe connection (a locked table holds it
    // for up to the lock timeout) and a readiness check always has the other.
    const environments = await rows<{ state: string; provider: string; n: string | number }>(
      "select state, case when provider_scope = 'shared' then provider else 'user' end as provider, count(*) as n from environments where state <> 'deleted' group by 1, 2",
    );
    const zones = await rows<{ state: string; kind: string; n: string | number }>("select state, kind, count(*) as n from zones where state not in ('released', 'denied', 'failed') group by 1, 2");
    counts.environments = environments.map((row) => ({ value: Number(row.n), labels: { state: row.state, provider: row.provider } }));
    counts.zones = zones.map((row) => ({ value: Number(row.n), labels: { state: row.state, kind: row.kind } }));
    const calls = await rows<{ state: string; n: string | number }>("select state, count(*) as n from agent_calls where state in ('queued', 'leased') group by 1");
    const online = await rows<{ n: string | number }>("select count(*) as n from agents where revoked_at is null and last_seen_at > now() - interval '90 seconds'");
    counts.agentCalls = calls.map((row) => ({ value: Number(row.n), labels: { state: row.state } }));
    counts.agents = online.map((row) => ({ value: Number(row.n), labels: {} }));
  };
  // Every replica reports the same totals from Postgres; dashboards take the max.
  const counts: Record<"environments" | "zones" | "agentCalls" | "agents", { value: number; labels: Record<string, string> }[]> = { environments: [], zones: [], agentCalls: [], agents: [] };
  metrics.gauge("islet_agent_queue_depth", "Agent calls waiting (queued) or being run (leased), across every agent").onCollect((observe) => {
    for (const { value, labels } of counts.agentCalls) observe(value, labels);
  });
  metrics.gauge("islet_agents_online", "Agents that polled within the last 90 seconds").onCollect((observe) => {
    for (const { value, labels } of counts.agents) observe(value, labels);
  });
  metrics.gauge("islet_environments", "Environments by state and provider (user-defined providers count as `user`)").onCollect((observe) => {
    for (const { value, labels } of counts.environments) observe(value, labels);
  });
  metrics.gauge("islet_zones", "Zones that hold or wait for capacity, by state and kind").onCollect((observe) => {
    for (const { value, labels } of counts.zones) observe(value, labels);
  });
  return m;
}
export type BrokerMetrics = ReturnType<typeof brokerMetrics>;

/** The gateway's metrics: proxied latency, open tunnels and bytes, by bounded labels only. */
export function gatewayMetrics(env?: NodeJS.ProcessEnv, shared?: Metrics) {
  // In the broker's process the gateway's instruments go on the broker's metrics, served on its one listener.
  const metrics: Metrics = shared ?? createMetrics({ service: "islet-gateway", ...(env ? { env } : {}) });
  return {
    metrics,
    requestDuration: metrics.histogram("islet_gateway_request_duration_seconds", "Gateway latency until the upstream answers (HTTP) or the tunnel is up (WebSocket), by kind and outcome", { unit: "s", buckets: SECONDS_BUCKETS }),
    websockets: metrics.upDownCounter("islet_gateway_websockets", "WebSocket tunnels open now"),
    bytes: metrics.counter("islet_gateway_proxied_bytes", "Bytes proxied, by direction (to the environment, or to the client)", "By"),
  };
}
export type GatewayMetrics = ReturnType<typeof gatewayMetrics>;
