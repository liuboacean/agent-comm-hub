/**
 * metrics.test.ts — Metrics 模块单元测试
 *
 * 覆盖：incrementCounter / setGauge / incrementMcpCall / getTopLimited / getMetricsOutput
 */
import { describe, it, expect } from "vitest";

import {
  incrementCounter,
  setGauge,
  incrementGauge,
  decrementGauge,
  getMetricsOutput,
  incrementMcpCall,
  trackHttpRequest,
  trackDbQuery,
  getTopLimited,
} from "../../src/metrics.js";

describe("Metrics — counters", () => {
  it("should increment a counter", () => {
    incrementCounter("ctr_test_a");
    const output = getMetricsOutput();
    expect(output).toContain("ctr_test_a");
  });

  it("should increment by value", () => {
    incrementCounter("ctr_test_b", { key: "x" }, 5);
    const output = getMetricsOutput();
    expect(output).toContain("ctr_test_b");
  });
});

describe("Metrics — gauges", () => {
  it("should set a gauge", () => {
    setGauge("g_test", 42);
    expect(getMetricsOutput()).toContain("g_test 42");
  });

  it("should increment a gauge", () => {
    incrementGauge("g_inc", 3);
    expect(getMetricsOutput()).toContain("g_inc");
  });

  it("should decrement a gauge", () => {
    decrementGauge("g_dec", 1);
    expect(getMetricsOutput()).toContain("g_dec");
  });
});

describe("Metrics — convenience functions", () => {
  it("incrementMcpCall", () => {
    incrementMcpCall("tool_a", "success", "admin");
    expect(getMetricsOutput()).toContain("mcp_calls_total");
  });

  it("trackHttpRequest", () => {
    trackHttpRequest("GET", "/api/test", 200, 15);
    const out = getMetricsOutput();
    expect(out).toContain("http_requests_total");
  });

  it("trackHttpRequest 第 5 参路由模板直接作 label（原始 path 不出现）", () => {
    trackHttpRequest("GET", "/api/tasks/12345", 200, 12, "/api/tasks/:id");
    const out = getMetricsOutput();
    expect(out).toContain('path="/api/tasks/:id"');
    expect(out).not.toContain('path="/api/tasks/12345"');
  });

  it("trackHttpRequest 旧 4 参兼容（simplifyPath 兜底归一化）", () => {
    trackHttpRequest("GET", "/api/tasks/abcdef12", 200, 12);
    expect(getMetricsOutput()).toContain('path="/api/tasks/:id"');
  });

  it("histogram 同 label 多次 observe 只保留一条序列（Map 去重）", () => {
    for (let i = 0; i < 20; i++) {
      trackDbQuery("hist_dedup_op", i);
    }
    const out = getMetricsOutput();
    const series = out.split("\n").filter((l) =>
      l.startsWith('db_query_duration_ms_count{operation="hist_dedup_op"')
    );
    expect(series).toHaveLength(1);
    expect(series[0]).toContain('} 20');
  });

  it("trackDbQuery", () => {
    trackDbQuery("SELECT", 5);
    expect(getMetricsOutput()).toContain("db_query_duration_ms");
  });
});

describe("Metrics — getTopLimited", () => {
  it("should return array", () => {
    incrementCounter("rate_limit_total", { agent_id: "a" });
    const top = getTopLimited(5);
    expect(Array.isArray(top)).toBe(true);
  });
});
