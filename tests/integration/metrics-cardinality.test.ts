/**
 * metrics-cardinality.test.ts — 路由模板打标与序列基数上限回归
 *
 * 验证 path label 有界、序列数封顶：
 *   - 按路由模板打标 / 未匹配归 "<unmatched>"（server.ts 接线在 metrics 层模拟）
 *   - counters / histograms 序列基数封顶，超限落固定 "<overflow>" 桶且不丢计数
 *   - /metrics 输出有界、Map 查找不随序列数线性退化
 *
 * 顶层设置 HUB_METRICS_MAX_SERIES=10 后动态 import，保证模块加载时上限生效。
 * 注意：metrics 是进程内单例，用例顺序有依赖（先测未填满的收敛，再测封顶）。
 */
import { describe, it, expect } from "vitest";

process.env.HUB_METRICS_MAX_SERIES = "10";
const m = await import("../../src/metrics.js");

function lines(prefix: string): string[] {
  return m.getMetricsOutput().split("\n").filter((l) => l.startsWith(prefix));
}

describe("metrics 序列基数封顶与路由打标", () => {
  it("未匹配路由统一 <unmatched>：1000 个不同 404 路径只产生 1 条序列且输出有界", () => {
    for (let i = 0; i < 1000; i++) {
      m.trackHttpRequest("GET", `/probe_path_${i}`, 404, 1, "<unmatched>");
    }
    const out = m.getMetricsOutput();
    expect(out).toContain('path="<unmatched>"');
    expect(out).not.toContain("/probe_path_");
    expect(lines('http_requests_total{')).toHaveLength(1);
    expect(lines('http_request_duration_ms_count{')).toHaveLength(1);
    expect(out.length).toBeLessThan(20_000);
  });

  it("counter 高基数被封顶到 MAX_SERIES，超限落 <overflow> 桶", () => {
    for (let i = 0; i < 50; i++) {
      m.incrementCounter("ctr_card_test", { path: `/x_${i}` });
    }
    const series = lines("ctr_card_test{");
    expect(series.length).toBeLessThanOrEqual(10);
    expect(m.getMetricsOutput()).toContain('_overflow="<overflow>"');
  });

  it("histogram 高基数被封顶到 MAX_SERIES（原数组线性扫描已改 Map）", () => {
    for (let i = 0; i < 50; i++) {
      m.observeHistogram("hist_card_test", i, { path: `/y_${i}` });
    }
    const series = lines("hist_card_test_count{");
    expect(series.length).toBeLessThanOrEqual(10);
    expect(series.some((l) => l.includes('_overflow="<overflow>"'))).toBe(true);
  });

  it("溢出桶计数不丢：后续超限请求持续累加同一条序列", () => {
    const before = lines('hist_card_test_count{_overflow="<overflow>"}')[0] ?? "";
    const countBefore = Number(before.split(" ").pop() ?? 0);
    for (let i = 0; i < 30; i++) {
      m.observeHistogram("hist_card_test", 1, { path: `/z_${i}` });
    }
    const after = lines('hist_card_test_count{_overflow="<overflow>"}')[0] ?? "";
    expect(Number(after.split(" ").pop() ?? 0)).toBe(countBefore + 30);
    expect(lines("hist_card_test_count{").length).toBeLessThanOrEqual(10);
  });

  it("Map 查找不随序列数线性退化（宽松防回归阈值）", () => {
    const start = Date.now();
    for (let i = 0; i < 2000; i++) {
      m.observeHistogram("hist_card_test", 1, { path: "already_exists" });
    }
    expect(Date.now() - start).toBeLessThan(500);
  });

  it("getTopLimited 仍可用（counters.values() 未受 Map 改造影响）", () => {
    m.incrementCounter("rate_limit_total", { agent_id: "card_agent" });
    expect(Array.isArray(m.getTopLimited(5))).toBe(true);
  });
});
