/**
 * metrics.ts — Prometheus 兼容指标（Phase 5b / Phase 3.1）
 * 零依赖实现，内存存储
 *
 * 指标：
 *   - mcp_calls_total{tool_name, status, role} : Counter
 *   - active_sse_connections : Gauge
 *   - message_delivery_total{status} : Counter
 *   - http_requests_total{method, path, status} : Counter
 *   - http_request_duration_ms{method, path} : Histogram (简易)
 *   - db_query_duration_ms{operation} : Histogram (简易)
 *   ──────────────────────────────── Phase 3.1 新增 ────────────────────────────────
 *   - hub_agents_online : Gauge
 *   - hub_messages_total{status} : Gauge
 *   - hub_trust_scores{agent_id} : Gauge
 */

import type { Database as DatabaseType } from "better-sqlite3";
import { getOnlineAgentIds } from "./identity.js";

// ─── Counter ─────────────────────────────────────────────

interface CounterMetric {
  _type: "counter";
  value: number;
  labels: Record<string, string>;
}

// P2-2 修复：原为无界数组 + 每次自增线性扫描（O(N)），高基数标签下内存/延迟退化。
// 改为 keyed Map，key = 指标名 + 排序后的 labels，查找 O(1)。
const counters: Map<string, CounterMetric> = new Map();

// 序列基数上限：固定 label 基数，避免高基数标签导致内存与 /metrics 输出无界增长。
// 超限的新序列统一收敛到固定 "<overflow>" 桶，计数不丢但序列数封顶。
const MAX_SERIES = (() => {
  const n = Number(process.env.HUB_METRICS_MAX_SERIES ?? 2000);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 2000;
})();
const OVERFLOW_LABEL = "<overflow>";

function metricKey(name: string, labels: Record<string, string>): string {
  const sorted = Object.entries(labels).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return name + "|" + sorted.map(([k, v]) => `${k}=${v}`).join(",");
}

/** 序列已存在或仍有余量 → 原 labels；否则收敛为固定溢出标签。 */
function boundedLabels(
  store: { has(key: string): boolean; readonly size: number },
  name: string, labels: Record<string, string>
): Record<string, string> {
  if (store.has(metricKey(name, labels)) || store.size < MAX_SERIES) return labels;
  return { _overflow: OVERFLOW_LABEL };
}

function getOrCreateCounter(name: string, labels: Record<string, string>): CounterMetric {
  const effective = boundedLabels(counters, name, labels);
  const key = metricKey(name, effective);
  const existing = counters.get(key);
  if (existing) return existing;
  const c: CounterMetric = { _type: "counter", value: 0, labels: { _name: name, ...effective } };
  counters.set(key, c);
  return c;
}

export function incrementCounter(name: string, labels: Record<string, string> = {}, value = 1): void {
  const c = getOrCreateCounter(name, labels);
  c.value += value;
}

// ─── Gauge ───────────────────────────────────────────────

const gauges: Record<string, number> = {};

export function setGauge(name: string, value: number): void {
  gauges[name] = value;
}

export function incrementGauge(name: string, value = 1): void {
  gauges[name] = (gauges[name] ?? 0) + value;
}

export function decrementGauge(name: string, value = 1): void {
  gauges[name] = (gauges[name] ?? 0) - value;
}

// ─── Histogram（简易分桶）─────────────────────────────────

interface HistogramMetric {
  _type: "histogram";
  _sum: number;
  _count: number;
  _min: number;
  _max: number;
  buckets: Record<string, number>;
  labels: Record<string, string>;
}

// 原为普通数组 + 每次查找全表线性扫描（O(N)），
// 与 counters 一并改为 keyed Map，并受 MAX_SERIES 基数上限约束。
const histograms: Map<string, HistogramMetric> = new Map();
const HISTOGRAM_BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];

function getOrCreateHistogram(name: string, labels: Record<string, string>): HistogramMetric {
  const effective = boundedLabels(histograms, name, labels);
  const key = metricKey(name, effective);
  const existing = histograms.get(key);
  if (existing) return existing;
  const h: HistogramMetric = {
    _type: "histogram",
    _sum: 0, _count: 0, _min: Infinity, _max: 0,
    buckets: {},
    labels: { _name: name, ...effective },
  };
  for (const b of HISTOGRAM_BUCKETS) h.buckets[String(b)] = 0;
  h.buckets["+Inf"] = 0;
  histograms.set(key, h);
  return h;
}

export function observeHistogram(name: string, valueMs: number, labels: Record<string, string> = {}): void {
  const h = getOrCreateHistogram(name, labels);
  h._sum += valueMs;
  h._count += 1;
  if (valueMs < h._min) h._min = valueMs;
  if (valueMs > h._max) h._max = valueMs;
  for (const b of HISTOGRAM_BUCKETS) {
    if (valueMs <= b) h.buckets[String(b)]++;
  }
  h.buckets["+Inf"]++;
}

// ─── Prometheus 文本输出 ─────────────────────────────────

function escapeLabelValue(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function formatLabels(labels: Record<string, string>): string {
  const entries = Object.entries(labels)
    .filter(([k]) => k !== "_name")
    .map(([k, v]) => `${k}="${escapeLabelValue(v)}"`);
  return entries.length > 0 ? `{${entries.join(",")}}` : "";
}

export function getMetricsOutput(): string {
  const lines: string[] = [];

  // 声明所有已知指标类型（即使无数据也输出 # TYPE，便于 Prometheus 发现）
  const declaredTypes: Record<string, string> = {
    mcp_calls_total: "counter",
    active_sse_connections: "gauge",
    message_delivery_total: "counter",
    http_requests_total: "counter",
    http_request_duration_ms: "histogram",
    db_query_duration_ms: "histogram",
    // Phase 3.1: Hub 数据库指标
    hub_agents_online: "gauge",
    hub_messages_total: "gauge",
    hub_trust_scores: "gauge",
  };

  const seenTypes = new Set<string>();

  // Counters
  for (const c of counters.values()) {
    const name = c.labels._name;
    seenTypes.add(name);
    const lbl = formatLabels(c.labels);
    lines.push(`# TYPE ${name} counter`);
    lines.push(`${name}${lbl} ${c.value}`);
  }

  // Gauges
  for (const [name, value] of Object.entries(gauges)) {
    seenTypes.add(name);
    lines.push(`# TYPE ${name} gauge`);
    lines.push(`${name} ${value}`);
  }

  // Histograms
  for (const h of histograms.values()) {
    const name = h.labels._name;
    seenTypes.add(name);
    const lbl = formatLabels(h.labels);
    lines.push(`# TYPE ${name} histogram`);
    // _sum, _count
    lines.push(`${name}_sum${lbl} ${Math.round(h._sum * 100) / 100}`);
    lines.push(`${name}_count${lbl} ${h._count}`);
    // _bucket
    for (const b of HISTOGRAM_BUCKETS) {
      lines.push(`${name}_bucket{le="${b}"${lbl ? ", " + lbl.slice(1, -1) : ""}} ${h.buckets[String(b)] ?? 0}`);
    }
    lines.push(`${name}_bucket{le="+Inf"${lbl ? ", " + lbl.slice(1, -1) : ""}} ${h.buckets["+Inf"] ?? 0}`);
  }

  // 声明尚未有数据的指标类型
  for (const [name, type] of Object.entries(declaredTypes)) {
    if (!seenTypes.has(name)) {
      lines.push(`# TYPE ${name} ${type}`);
      if (type === "counter" || type === "gauge") {
        lines.push(`${name} 0`);
      }
    }
  }

  return lines.join("\n") + "\n";
}

// ─── 便捷函数（供 tools.ts / server.ts 埋点用） ───────────

export function incrementMcpCall(toolName: string, status: "success" | "error" | "denied", role: string): void {
  incrementCounter("mcp_calls_total", { tool_name: toolName, status, role });
}

/**
 * @param routePath Express 匹配到的路由模板（如 "/api/tasks/:id"）；未匹配路由由调用方
 *   传 "<unmatched>"。提供时直接用作 path label，从源头消除 404 路径的高基数。
 *   不传（旧 4 参调用）时退回 simplifyPath 兜底，保持兼容。
 */
export function trackHttpRequest(
  method: string, path: string, statusCode: number, durationMs: number, routePath?: string
): void {
  const labelPath = routePath ?? simplifyPath(path);
  incrementCounter("http_requests_total", { method, path: labelPath, status: String(statusCode) });
  observeHistogram("http_request_duration_ms", durationMs, { method, path: labelPath });
}

export function trackDbQuery(operation: string, durationMs: number): void {
  observeHistogram("db_query_duration_ms", durationMs, { operation });
}

function simplifyPath(path: string): string {
  // /api/tasks/abc123 → /api/tasks/:id
  return path.replace(/\/[a-f0-9-]{8,}/g, "/:id").replace(/\/\d+/g, "/:id");
}

// ─── Phase 3.1: Hub 数据库指标采集 ────────────────────────────────────────

/**
 * 从 SQLite 数据库采集 Hub 层指标，返回 Prometheus 文本格式字符串。
 * 由 server.ts 在 /metrics 路由中调用。
 */
export function collectHubMetrics(db: DatabaseType): string {
  const lines: string[] = [];

  // 1. hub_agents_online — 在线 Agent 数量（统一判定：SSE 连接 OR 近期心跳）
  try {
    const online = getOnlineAgentIds();
    lines.push(`# TYPE hub_agents_online gauge`);
    lines.push(`# HELP hub_agents_online Number of agents currently online`);
    lines.push(`hub_agents_online ${online.length}`);
  } catch (e) {
    lines.push(`# TYPE hub_agents_online gauge`);
    lines.push(`hub_agents_online 0`);
  }

  // 2. hub_messages_total — 消息总数（按 status 分类）
  try {
    const rows = db.prepare(
      `SELECT status, COUNT(*) as cnt FROM messages GROUP BY status`
    ).all() as { status: string; cnt: number }[];
    lines.push(`# TYPE hub_messages_total gauge`);
    lines.push(`# HELP hub_messages_total Total messages by delivery status`);
    for (const r of rows) {
      lines.push(`hub_messages_total{status="${escapeLabelValue(r.status)}"} ${r.cnt}`);
    }
  } catch (e) {
    lines.push(`# TYPE hub_messages_total gauge`);
    lines.push(`hub_messages_total{status="unknown"} 0`);
  }

  // 3. hub_trust_scores — 各 Agent 的 trust_score
  try {
    const rows = db.prepare(
      `SELECT agent_id, trust_score FROM agents`
    ).all() as { agent_id: string; trust_score: number }[];
    lines.push(`# TYPE hub_trust_scores gauge`);
    lines.push(`# HELP hub_trust_scores Trust score per agent (0-100)`);
    for (const r of rows) {
      lines.push(`hub_trust_scores{agent_id="${escapeLabelValue(r.agent_id)}"} ${r.trust_score}`);
    }
  } catch (e) {
    lines.push(`# TYPE hub_trust_scores gauge`);
    lines.push(`hub_trust_scores{agent_id="unknown"} 0`);
  }

  return lines.join("\n") + "\n";
}

// ─── P2-8: 限流 Top N 查询 ─────────────────────────────

/**
 * 获取限流触发次数 Top N（按 agent_id 分组）
 * 从 counters 中过滤 rate_limit_total 指标，按值降序排列
 */
export function getTopLimited(n: number = 10): Array<{ agent_id: string; count: number }> {
  const agentCounts = new Map<string, number>();

  for (const c of counters.values()) {
    if (c.labels._name === "rate_limit_total") {
      const agentId = c.labels.agent_id ?? "unknown";
      const current = agentCounts.get(agentId) ?? 0;
      agentCounts.set(agentId, current + c.value);
    }
  }

  return Array.from(agentCounts.entries())
    .map(([agent_id, count]) => ({ agent_id, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, n);
}
