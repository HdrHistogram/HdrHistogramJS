import { describe, expect, it } from "vitest";
import { UNIT_LABEL, UNIT_NS, UNIT_SHORT, makeDurationFormatter, parseDuration, fmtCount, fmtPct, fmtShare, fmtClock, fmtSpan } from "./format";

// Test list for src/format.ts. Oracle: the strings the page shows (golden-baseline.json) and the
// prototype's formatting rules they came from.

describe("makeDurationFormatter", () => {
  const ns = makeDurationFormatter("ns");

  it("zero renders as '0' without a unit", () => {
    expect(ns(0)).toBe("0");
  });
  it("values below 1 us render in ns", () => {
    expect(ns(999)).toBe("999 ns");
  });
  it("1000 ns is the boundary and renders as 1 us", () => {
    expect(ns(1000)).toBe("1 \u00b5s");
  });
  it("999 us stays in us; 1 ms (1e6 ns) is the boundary to ms", () => {
    expect(ns(999_000)).toBe("999 \u00b5s");
    expect(ns(1e6)).toBe("1 ms");
  });
  it("1 s and above render in s", () => {
    expect(ns(1e9)).toBe("1 s");
    expect(ns(2.31e9)).toBe("2.31 s");
  });
  it("keeps 3 significant digits", () => {
    expect(ns(14.7e6)).toBe("14.7 ms");
    expect(ns(635e6)).toBe("635 ms");
    expect(ns(1.43e9)).toBe("1.43 s");
  });
  it("rounds to 3 significant digits", () => {
    expect(ns(1.2345e6)).toBe("1.23 ms");
  });
  it("reads the raw value in the recorded unit", () => {
    expect(makeDurationFormatter("us")(1)).toBe("1 \u00b5s");
    expect(makeDurationFormatter("ms")(1500)).toBe("1.5 s");
  });
  it("NaN and Infinity render as '-'", () => {
    expect(ns(NaN)).toBe("-");
    expect(ns(Infinity)).toBe("-");
  });
  it("the unit is chosen after rounding: 999.9 ns renders 1 us, not 1000 ns", () => {
    expect(ns(999.9)).toBe("1 µs");
  });
  it("the unit is chosen after rounding at every boundary (us to ms, ms to s)", () => {
    expect(ns(999_960)).toBe("1 ms");
    expect(ns(999.96e6)).toBe("1 s");
  });
  it("values that round below the boundary keep the smaller unit", () => {
    expect(ns(999.4)).toBe("999 ns");
    expect(ns(999_400)).toBe("999 µs");
  });
  it("negative durations use the same unit selection as positive ones", () => {
    expect(makeDurationFormatter("ms")(-1.5)).toBe("-1.5 ms");
    expect(ns(-1500)).toBe("-1.5 µs");
    expect(ns(-999.9)).toBe("-1 µs");
    expect(ns(-5)).toBe("-5 ns");
  });
});

describe("parseDuration", () => {
  it("'100ms' parses to 100 in a ms recording unit", () => {
    expect(parseDuration("100ms", "ms")).toBe(100);
  });
  it("'2.5 s' parses to 2500 when the recording unit is ms", () => {
    expect(parseDuration("2.5 s", "ms")).toBe(2500);
  });
  it("'750us' and '750\u00b5s' both parse as 750 us", () => {
    expect(parseDuration("750us", "us")).toBe(750);
    expect(parseDuration("750\u00b5s", "us")).toBe(750);
  });
  it("is case-insensitive and tolerates surrounding whitespace", () => {
    expect(parseDuration("  100 MS ", "ms")).toBe(100);
  });
  it("returns the value in the recording unit: '1 ms' with unit us is 1000", () => {
    expect(parseDuration("1 ms", "us")).toBe(1000);
  });
  it("keeps fractions of the recording unit: '250us' in ms is 0.25", () => {
    expect(parseDuration("250us", "ms")).toBe(0.25);
  });
  it("owner's decision: a bare number is milliseconds whatever the recording unit", () => {
    expect(parseDuration("100", "us")).toBe(100_000);
  });
  it("accepts the Greek mu letter U+03BC as microseconds, like the micro sign U+00B5", () => {
    expect(parseDuration("5\u03bcs", "ms")).toBeCloseTo(0.005, 12);
    expect(parseDuration("5\u00b5s", "ms")).toBeCloseTo(0.005, 12);
  });
  it("accepts the capital Greek mu U+039C as microseconds too", () => {
    expect(parseDuration("5\u039cs", "ms")).toBeCloseTo(0.005, 12);
  });
  it("other Greek letters are still invalid text", () => {
    expect(parseDuration("5\u03bbs", "ms")).toBeNull();
  });
  it("invalid text returns null", () => {
    for (const text of ["", "abc", "ms", "100 min", "1.2.3ms", "1e3ms", "."]) {
      expect(parseDuration(text, "ms"), text).toBeNull();
    }
  });
  it("zero and negative durations return null", () => {
    expect(parseDuration("0ms", "ms")).toBeNull();
    expect(parseDuration("0", "ms")).toBeNull();
    expect(parseDuration("-1ms", "ms")).toBeNull();
  });
  it("'5.' is accepted as 5", () => {
    expect(parseDuration("5.", "ms")).toBe(5);
  });
  it("round trips with makeDurationFormatter for a whole value", () => {
    expect(parseDuration(makeDurationFormatter("ns")(635e6), "ns")).toBe(635e6);
  });
});

describe("fmtCount", () => {
  it("below 10,000 shows an integer with thousands separators", () => {
    expect(fmtCount(9_999)).toBe("9,999");
    expect(fmtCount(1537)).toBe("1,537");
  });
  it("rounds to the nearest integer below 10,000", () => {
    expect(fmtCount(1234.6)).toBe("1,235");
  });
  it("10,000 switches to K, with 3 significant digits", () => {
    expect(fmtCount(10_000)).toBe("10K");
    expect(fmtCount(12_345)).toBe("12.3K");
    expect(fmtCount(466_123)).toBe("466K");
  });
  it("millions render as M and billions as B", () => {
    expect(fmtCount(1.5e6)).toBe("1.5M");
    expect(fmtCount(6.48e6)).toBe("6.48M");
    expect(fmtCount(2.5e9)).toBe("2.5B");
  });
  it("negative small counts keep the sign and the separator", () => {
    expect(fmtCount(-1234)).toBe("-1,234");
  });
  it("0 renders as '0'", () => {
    expect(fmtCount(0)).toBe("0");
  });
  it("the unit is chosen after rounding: 9,999.6 renders 10K, not 10,000", () => {
    expect(fmtCount(9_999.6)).toBe("10K");
    expect(fmtCount(9_999.4)).toBe("9,999");
  });
  it("the unit is chosen after rounding: 999,999 renders 1M, never 1000K", () => {
    expect(fmtCount(999_999)).toBe("1M");
    expect(fmtCount(999_400)).toBe("999K");
  });
  it("trillions render as T: 1e12 is 1T, not 1000B", () => {
    expect(fmtCount(1e12)).toBe("1T");
    expect(fmtCount(1.5e12)).toBe("1.5T");
  });
  it("negative counts use the same unit selection as positive ones", () => {
    expect(fmtCount(-12_345)).toBe("-12.3K");
    expect(fmtCount(-999_999)).toBe("-1M");
  });
  it("NaN and Infinity render as '-'", () => {
    expect(fmtCount(NaN)).toBe("-");
    expect(fmtCount(Infinity)).toBe("-");
  });
});

describe("fmtPct", () => {
  it("shows integers and decimals as they are", () => {
    expect(fmtPct(99)).toBe("99%");
    expect(fmtPct(99.9)).toBe("99.9%");
    expect(fmtPct(99.72)).toBe("99.72%");
    expect(fmtPct(99.99)).toBe("99.99%");
  });
  it("100 renders 100%", () => {
    expect(fmtPct(100)).toBe("100%");
  });
  it("keeps at most 4 decimals by default, rounded: 99.99999 renders 100%", () => {
    expect(fmtPct(99.99999)).toBe("100%");
    expect(fmtPct(99.12345)).toBe("99.1235%");
  });
  it("maxDecimals limits the decimals: fmtPct(99.123, 2) renders 99.12%", () => {
    expect(fmtPct(99.123, 2)).toBe("99.12%");
  });
  it("NaN and Infinity render as '-'", () => {
    expect(fmtPct(NaN)).toBe("-");
    expect(fmtPct(Infinity)).toBe("-");
  });
});

describe("fmtShare", () => {
  it("fractions of 1 or more render 100%", () => {
    expect(fmtShare(1)).toBe("100%");
    expect(fmtShare(1.5)).toBe("100%");
  });
  it("0 renders 0.0%", () => {
    expect(fmtShare(0)).toBe("0.0%");
  });
  it("one decimal while the miss from 100% is at least 1", () => {
    expect(fmtShare(0.5)).toBe("50.0%");
    expect(fmtShare(0.976)).toBe("97.6%");
    expect(fmtShare(0.99)).toBe("99.0%");
  });
  it("two decimals while the miss is at least 0.1", () => {
    expect(fmtShare(0.9985)).toBe("99.85%");
  });
  it("three decimals while the miss is at least 0.01", () => {
    expect(fmtShare(0.99973)).toBe("99.973%");
    expect(fmtShare(0.9999)).toBe("99.990%");
  });
  it("four decimals below that", () => {
    expect(fmtShare(0.99996)).toBe("99.9960%");
    expect(fmtShare(0.999995)).toBe("99.9995%");
  });
  it("floors instead of rounding, so 99.9999% never shows as 100%", () => {
    expect(fmtShare(0.999999)).toBe("99.9999%");
    expect(fmtShare(0.9999999)).toBe("99.9999%");
  });
  it("float noise does not move the floor: 0.29 renders 29.0% (0.29 * 100 is 28.999...)", () => {
    expect(fmtShare(0.29)).toBe("29.0%");
    expect(fmtShare(0.57)).toBe("57.0%");
    expect(fmtShare(0.58)).toBe("58.0%");
  });
  it("the floor is taken on the decimal value: 0.9999999 never shows as 100%", () => {
    expect(fmtShare(0.9999999)).toBe("99.9999%");
    expect(fmtShare(0.99999999999)).toBe("99.9999%");
  });
  it("NaN and Infinity render as '-'", () => {
    expect(fmtShare(NaN)).toBe("-");
    expect(fmtShare(Infinity)).toBe("-");
  });
});

describe("fmtClock", () => {
  it("shows 24h HH:MM:SS in Europe/Paris: 09:00 UTC in December renders 10:00:00", () => {
    expect(fmtClock(Date.UTC(2026, 11, 12, 9, 0, 0))).toBe("10:00:00");
    expect(fmtClock(Date.UTC(2026, 11, 12, 9, 3, 45))).toBe("10:03:45");
  });
  it("follows summer time (CEST): 12:00 UTC in July renders 14:00:00", () => {
    expect(fmtClock(Date.UTC(2026, 6, 1, 12, 0, 0))).toBe("14:00:00");
  });
  it("drops the milliseconds", () => {
    expect(fmtClock(Date.UTC(2026, 11, 12, 9, 0, 0, 999))).toBe("10:00:00");
  });
  it("midnight local renders 00:00:00", () => {
    expect(fmtClock(Date.UTC(2026, 11, 11, 23, 0, 0))).toBe("00:00:00");
  });
  it("shows local time, read the same way as the Date getters", () => {
    const d = new Date(Date.UTC(2026, 11, 12, 14, 7, 9));
    const pad = (n: number) => String(n).padStart(2, "0");
    expect(fmtClock(d.getTime())).toBe(`${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`);
  });
  it("NaN and Infinity render as '-'", () => {
    expect(fmtClock(NaN)).toBe("-");
    expect(fmtClock(Infinity)).toBe("-");
  });
});

describe("fmtSpan", () => {
  it("0 renders 0 s", () => {
    expect(fmtSpan(0)).toBe("0 s");
  });
  it("under 90 s shows seconds", () => {
    expect(fmtSpan(1500)).toBe("1.5 s");
    expect(fmtSpan(62_000)).toBe("62 s");
    expect(fmtSpan(89_000)).toBe("89 s");
  });
  it("90 s is the boundary to minutes", () => {
    expect(fmtSpan(90_000)).toBe("1.5 min");
    expect(fmtSpan(150_000)).toBe("2.5 min");
  });
  it("under 5400 s shows minutes", () => {
    expect(fmtSpan(5_399_000)).toBe("90 min");
    expect(fmtSpan(3_600_000)).toBe("60 min");
  });
  it("5400 s is the boundary to hours", () => {
    expect(fmtSpan(5_400_000)).toBe("1.5 h");
  });
  it("NaN and Infinity render as '-'", () => {
    expect(fmtSpan(NaN)).toBe("-");
    expect(fmtSpan(Infinity)).toBe("-");
  });
});

describe("constants", () => {
  it("UNIT_NS maps ns/us/ms/s to 1, 1e3, 1e6, 1e9", () => {
    expect(UNIT_NS).toEqual({ ns: 1, us: 1e3, ms: 1e6, s: 1e9 });
  });
  it("UNIT_SHORT uses the micro sign for us, and UNIT_LABEL spells the names out", () => {
    expect(UNIT_SHORT).toEqual({ ns: "ns", us: "\u00b5s", ms: "ms", s: "s" });
    expect(UNIT_LABEL).toEqual({ ns: "nanoseconds", us: "microseconds", ms: "milliseconds", s: "seconds" });
  });
});
