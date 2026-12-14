import { describe, expect, it } from "vitest";
import { costOf, priceFor, tokensOf } from "./claude-local.ts";

describe("priceFor", () => {
  it("matches by model id prefix and falls back to the current Opus", () => {
    expect(priceFor("claude-sonnet-5-20260101")[0]).toBe(2);
    expect(priceFor("claude-haiku-4-5-20251001")[1]).toBe(5);
    expect(priceFor("claude-sonnet-4-5-20250929")[0]).toBe(3);
    expect(priceFor("claude-opus-4-20250514")[0]).toBe(15);
    expect(priceFor("something-new")).toEqual(priceFor("claude-opus-5-5"));
    expect(priceFor("")).toEqual(priceFor("claude-opus-5-5"));
  });

  it("prefers the longest prefix, so a point release is not priced as its base model", () => {
    // Rates from the pricing page, read 2026-12-14: [input, output, read, 5m write, 1h write].
    expect(priceFor("claude-opus-5-5")).toEqual([4, 20, 0.2, 5, 8]);
    expect(priceFor("claude-opus-5")).toEqual([5, 25, 0.5, 6.25, 10]);
    expect(priceFor("claude-sonnet-5-5")).toEqual([2, 10, 0.1, 2.5, 4]);
    expect(priceFor("claude-sonnet-5")).toEqual([2, 10, 0.2, 2.5, 4]);
    expect(priceFor("claude-fable-5-2")).toEqual([8, 40, 0.2, 10, 16]);
    expect(priceFor("claude-fable-5-1")).toEqual([10, 50, 0.25, 12.5, 20]);
    expect(priceFor("claude-fable-5")).toEqual([10, 50, 1, 12.5, 20]);
    expect(priceFor("claude-haiku-5-5")).toEqual([0.1, 0.5, 0.01, 0.125, 0.2]);
  });

  it("gives Haiku 5.5 its long-prompt card only above 100,000 prompt tokens", () => {
    expect(priceFor("claude-haiku-5-5", 100_000)[0]).toBe(0.1);
    expect(priceFor("claude-haiku-5-5", 100_001)).toEqual([0.5, 2.5, 0.05, 0.625, 1]);
    expect(priceFor("claude-opus-5-5", 900_000)[0]).toBe(4);
  });
});

describe("costOf", () => {
  it("prices each token class at its own rate, per million", () => {
    // Sonnet 5: $2 in, $10 out, $0.20 cache read, $2.50 5m write, $4 1h write.
    const cost = costOf("claude-sonnet-5", {
      input_tokens: 1_000_000,
      output_tokens: 100_000,
      cache_read_input_tokens: 500_000,
      cache_creation: { ephemeral_5m_input_tokens: 200_000, ephemeral_1h_input_tokens: 100_000 },
    });
    expect(cost.toFixed(2)).toBe((2 + 1 + 0.1 + 0.5 + 0.4).toFixed(2));
  });
  it("uses the legacy cache_creation_input_tokens field when the breakdown is missing", () => {
    const cost = costOf("claude-sonnet-5", { cache_creation_input_tokens: 1_000_000 });
    expect(cost).toBe(2.5);
  });
  it("counts cache reads and writes toward Haiku 5.5's prompt length", () => {
    // 1,000 input + 99,000 read + 1,000 written = 101,000 prompt tokens: the higher card.
    const long = costOf("claude-haiku-5-5", {
      input_tokens: 1_000,
      output_tokens: 1_000,
      cache_read_input_tokens: 99_000,
      cache_creation: { ephemeral_5m_input_tokens: 1_000 },
    });
    expect(long).toBeCloseTo((1_000 * 0.5 + 1_000 * 2.5 + 99_000 * 0.05 + 1_000 * 0.625) / 1e6, 10);
    // 98,000 read instead: exactly 100,000, still the lower card.
    const short = costOf("claude-haiku-5-5", {
      input_tokens: 1_000,
      output_tokens: 1_000,
      cache_read_input_tokens: 98_000,
      cache_creation: { ephemeral_5m_input_tokens: 1_000 },
    });
    expect(short).toBeCloseTo((1_000 * 0.1 + 1_000 * 0.5 + 98_000 * 0.01 + 1_000 * 0.125) / 1e6, 10);
  });
  it("treats missing counters as zero", () => {
    expect(costOf("claude-opus-5", {})).toBe(0);
    expect(tokensOf({})).toBe(0);
  });
});

describe("tokensOf", () => {
  it("sums every token class", () => {
    expect(
      tokensOf({ input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 }),
    ).toBe(10);
  });
});
