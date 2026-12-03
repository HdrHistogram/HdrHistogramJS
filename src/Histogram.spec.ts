import { build } from ".";
import JsHistogram from "./JsHistogram";
import { NO_TAG } from "./Histogram";
import Int32Histogram from "./Int32Histogram";
import { initWebAssembly, WasmHistogram } from "./wasm";
import Int8Histogram from "./Int8Histogram";
import Histogram from "./Histogram";
import { BuildRequest } from "./HistogramBuilder";
import {
  decodeFromCompressedBase64,
  encodeIntoCompressedBase64,
} from "./encoding";

class HistogramForTests extends JsHistogram {
  //constructor() {}

  clearCounts() {}

  incrementCountAtIndex(index: number): void {}

  incrementTotalCount(): void {}

  addToTotalCount(value: number) {}

  setTotalCount(totalCount: number) {}

  resize(newHighestTrackableValue: number): void {
    this.establishSize(newHighestTrackableValue);
  }

  addToCountAtIndex(index: number, value: number): void {}

  setCountAtIndex(index: number, value: number): void {}

  getTotalCount() {
    return 0;
  }

  getCountAtIndex(index: number): number {
    return 0;
  }

  protected _getEstimatedFootprintInBytes() {
    return 42;
  }

  copyCorrectedForCoordinatedOmission(
    expectedIntervalBetweenValueSamples: number
  ) {
    return this;
  }
}

describe("Histogram initialization", () => {
  let histogram: JsHistogram;
  beforeEach(() => {
    histogram = new HistogramForTests(1, Number.MAX_SAFE_INTEGER, 3);
  });

  it("should set sub bucket size", () => {
    expect(histogram.subBucketCount).toBe(2048);
  });

  it("should set resize to false when max value specified", () => {
    expect(histogram.autoResize).toBe(false);
  });

  it("should compute counts array length", () => {
    expect(histogram.countsArrayLength).toBe(45056);
  });

  it("should compute bucket count", () => {
    expect(histogram.bucketCount).toBe(43);
  });

  it("should set min non zero value", () => {
    expect(histogram.minNonZeroValue).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("should set max value", () => {
    expect(histogram.maxValue).toBe(0);
  });
});

describe("Histogram recording values", () => {
  it("should compute count index when value in first bucket", () => {
    // given
    const histogram = new HistogramForTests(1, Number.MAX_SAFE_INTEGER, 3);
    // when
    const index = histogram.countsArrayIndex(2000); // 2000 < 2048
    expect(index).toBe(2000);
  });

  it("should compute count index when value outside first bucket", () => {
    // given
    const histogram = new HistogramForTests(1, Number.MAX_SAFE_INTEGER, 3);
    // when
    const index = histogram.countsArrayIndex(2050); // 2050 > 2048
    // then
    expect(index).toBe(2049);
  });

  it("should compute count index taking into account lowest discernible value", () => {
    // given
    const histogram = new HistogramForTests(2000, Number.MAX_SAFE_INTEGER, 2);
    // when
    const index = histogram.countsArrayIndex(16000);
    // then
    expect(index).toBe(15);
  });

  it("should compute count index of a big value taking into account lowest discernible value", () => {
    // given
    const histogram = new HistogramForTests(2000, Number.MAX_SAFE_INTEGER, 2);
    // when
    const bigValue = Number.MAX_SAFE_INTEGER - 1;
    const index = histogram.countsArrayIndex(bigValue);
    // then
    expect(index).toBe(4735);
  });

  it("should update min non zero value", () => {
    // given
    const histogram = new HistogramForTests(1, Number.MAX_SAFE_INTEGER, 3);
    // when
    histogram.recordValue(123);
    // then
    expect(histogram.minNonZeroValue).toBe(123);
  });

  it("should update max value", () => {
    // given
    const histogram = new HistogramForTests(1, Number.MAX_SAFE_INTEGER, 3);
    // when
    histogram.recordValue(123);
    // then
    expect(histogram.maxValue).toBe(123);
  });

  it("should not inflate max value when lowest discernible value is above 1", () => {
    // given lowest=1000 => unitMagnitude=9, unitMagnitudeMask=511
    const histogram = new HistogramForTests(1000, Number.MAX_SAFE_INTEGER, 3);
    // when
    histogram.recordValue(9999000000);
    // then (value | mask as in the Java original, not value + mask)
    expect(histogram.maxValue).toBe(9999000063);
    // when the low 9 bits are already all set
    histogram.recordValue(9999000063);
    // then the value is left untouched
    expect(histogram.maxValue).toBe(9999000063);
  });

  it("should throw an error when value bigger than highest trackable value", () => {
    // given
    const histogram = new HistogramForTests(1, 4096, 3);
    // when then
    expect(() => histogram.recordValue(9000)).toThrowError();
  });

  it("should not throw an error when autoresize enable and value bigger than highest trackable value", () => {
    // given
    const histogram = new HistogramForTests(1, 4096, 3);
    histogram.autoResize = true;
    // when then
    expect(() => histogram.recordValue(9000)).not.toThrowError();
  });

  it("should increase counts array size when recording value bigger than highest trackable value", () => {
    // given
    const histogram = new HistogramForTests(1, 4096, 3);
    histogram.autoResize = true;
    // when
    histogram.recordValue(9000);
    // then
    expect(histogram.highestTrackableValue).toBeGreaterThan(9000);
  });
});

describe("Histogram computing statistics", () => {
  const histogram = new Int32Histogram(1, Number.MAX_SAFE_INTEGER, 3);

  it("should compute mean value", () => {
    // given
    histogram.reset();
    // when
    histogram.recordValue(25);
    histogram.recordValue(50);
    histogram.recordValue(75);
    // then
    expect(histogram.mean).toBe(50);
  });

  it("should compute standard deviation", () => {
    // given
    histogram.reset();
    // when
    histogram.recordValue(25);
    histogram.recordValue(50);
    histogram.recordValue(75);
    // then
    expect(histogram.stdDeviation).toBeGreaterThan(20.4124);
    expect(histogram.stdDeviation).toBeLessThan(20.4125);
  });

  it("should compute percentile distribution", () => {
    // given
    histogram.reset();
    // when
    histogram.recordValue(25);
    histogram.recordValue(50);
    histogram.recordValue(75);
    // then
    const expectedResult = `       Value     Percentile TotalCount 1/(1-Percentile)

      25.000 0.000000000000          1           1.00
      25.000 0.100000000000          1           1.11
      25.000 0.200000000000          1           1.25
      25.000 0.300000000000          1           1.43
      50.000 0.400000000000          2           1.67
      50.000 0.500000000000          2           2.00
      50.000 0.550000000000          2           2.22
      50.000 0.600000000000          2           2.50
      50.000 0.650000000000          2           2.86
      75.000 0.700000000000          3           3.33
      75.000 1.000000000000          3
#[Mean    =       50.000, StdDeviation   =       20.412]
#[Max     =       75.000, Total count    =            3]
#[Buckets =           43, SubBuckets     =         2048]
`;
    expect(histogram.outputPercentileDistribution()).toBe(expectedResult);
  });

  it("should compute percentile distribution in csv format", () => {
    // given
    histogram.reset();
    // when
    histogram.recordValue(25);
    histogram.recordValue(50);
    histogram.recordValue(75);
    // then
    const expectedResult = `"Value","Percentile","TotalCount","1/(1-Percentile)"
25.000,0.000000000000,1,1.00
25.000,0.100000000000,1,1.11
25.000,0.200000000000,1,1.25
25.000,0.300000000000,1,1.43
50.000,0.400000000000,2,1.67
50.000,0.500000000000,2,2.00
50.000,0.550000000000,2,2.22
50.000,0.600000000000,2,2.50
50.000,0.650000000000,2,2.86
75.000,0.700000000000,3,3.33
75.000,1.000000000000,3,Infinity
`;
    expect(
      histogram.outputPercentileDistribution(undefined, undefined, true)
    ).toBe(expectedResult);
  });

  it("should compute percentile distribution in JSON format with rounding according to number of significant digits", () => {
    // given
    histogram.reset();
    // when
    histogram.recordValue(25042);
    histogram.recordValue(50042);
    histogram.recordValue(75042);
    // then
    const { summary } = histogram;
    expect(summary.p50).toEqual(50000);
  });
});

describe("Histogram correcting coordinated omissions", () => {
  const histogram = new Int32Histogram(1, Number.MAX_SAFE_INTEGER, 3);

  it("should generate additional values when recording", () => {
    // given
    histogram.reset();
    // when
    histogram.recordValueWithExpectedInterval(207, 100);
    // then
    expect(histogram.totalCount).toBe(2);
    expect(histogram.minNonZeroValue).toBe(107);
    expect(histogram.maxValue).toBe(207);
  });

  it("should generate additional values when correcting after recording", () => {
    // given
    histogram.reset();
    histogram.recordValue(207);
    histogram.recordValue(207);
    // when
    const correctedHistogram =
      histogram.copyCorrectedForCoordinatedOmission(100);
    // then
    expect(correctedHistogram.totalCount).toBe(4);
    expect(correctedHistogram.minNonZeroValue).toBe(107);
    expect(correctedHistogram.maxValue).toBe(207);
  });

  it("should not generate additional values when correcting after recording", () => {
    // given
    histogram.reset();
    histogram.recordValue(207);
    histogram.recordValue(207);
    // when
    const correctedHistogram =
      histogram.copyCorrectedForCoordinatedOmission(1000);
    // then
    expect(correctedHistogram.totalCount).toBe(2);
    expect(correctedHistogram.minNonZeroValue).toBe(207);
    expect(correctedHistogram.maxValue).toBe(207);
  });
});

describe("WASM Histogram not initialized", () => {
  it("should throw a clear error message", () => {
    expect(() => build({ useWebAssembly: true })).toThrow(
      "WebAssembly is not ready yet"
    );
    expect(() => WasmHistogram.build()).toThrow("WebAssembly is not ready yet");
    expect(() => WasmHistogram.decode(null as any)).toThrow(
      "WebAssembly is not ready yet"
    );
  });
});

describe("WASM Histogram not happy path", () => {
  beforeEach(initWebAssembly);
  it("should throw a clear error message when used after destroy", () => {
    const destroyedHistogram = build({ useWebAssembly: true });
    destroyedHistogram.destroy();
    expect(() => destroyedHistogram.recordValue(42)).toThrow(
      "Cannot use a destroyed histogram"
    );
  });
  it("should throw a clear error message when used after async dispose", async () => {
    const histogram = build({ useWebAssembly: true });
    await histogram[Symbol.asyncDispose]();
    expect(() => histogram.recordValue(42)).toThrow(
      "Cannot use a destroyed histogram"
    );
  });
  it("should release WASM memory when leaving an `await using` scope", async () => {
    let leaked: Histogram;
    {
      await using histogram = build({ useWebAssembly: true });
      histogram.recordValue(42);
      expect(histogram.totalCount).toBe(1);
      leaked = histogram;
    }
    expect(() => leaked.recordValue(42)).toThrow(
      "Cannot use a destroyed histogram"
    );
  });
  it("should not crash when displayed after destroy", () => {
    const destroyedHistogram = build({ useWebAssembly: true });
    destroyedHistogram.destroy();
    expect(destroyedHistogram + "").toEqual("Destroyed WASM histogram");
  });
  it("should throw a clear error message when added to a JS regular Histogram", () => {
    const wasmHistogram = build({ useWebAssembly: true });
    const jsHistogram = build({ useWebAssembly: false });
    expect(() => jsHistogram.add(wasmHistogram)).toThrow(
      "Cannot add a WASM histogram to a regular JS histogram"
    );
  });
  it("should throw a clear error message when trying to add a JS regular Histogram", () => {
    const wasmHistogram = build({ useWebAssembly: true });
    const jsHistogram = build({ useWebAssembly: false });
    expect(() => wasmHistogram.add(jsHistogram)).toThrow(
      "Cannot add a regular JS histogram to a WASM histogram"
    );
  });

  it("should throw a clear error message when substracted to a JS regular Histogram", () => {
    const wasmHistogram = build({ useWebAssembly: true });
    const jsHistogram = build({ useWebAssembly: false });
    expect(() => jsHistogram.subtract(wasmHistogram)).toThrow(
      "Cannot subtract a WASM histogram to a regular JS histogram"
    );
  });
  it("should throw a clear error message when trying to add a JS regular Histogram", () => {
    const wasmHistogram = build({ useWebAssembly: true });
    const jsHistogram = build({ useWebAssembly: false });
    expect(() => wasmHistogram.subtract(jsHistogram)).toThrow(
      "Cannot subtract a regular JS histogram to a WASM histogram"
    );
  });
});

describe("WASM estimated memory footprint", () => {
  beforeAll(initWebAssembly);

  it("should be a little bit more than js footprint for packed histograms", async () => {
    await using wasmHistogram = build({
      useWebAssembly: true,
      bitBucketSize: "packed",
    });
    expect(wasmHistogram.estimatedFootprintInBytes).toBeGreaterThan(
      build({ bitBucketSize: "packed" }).estimatedFootprintInBytes
    );
  });
});

describe("WASM Histogram correcting coordinated omissions", () => {
  beforeAll(initWebAssembly);

  it("should generate additional values when recording", async () => {
    // given
    await using histogram = build({ useWebAssembly: true });
    histogram.reset();
    // when
    histogram.recordValueWithExpectedInterval(207, 100);
    // then
    expect(histogram.totalCount).toBe(2);
    expect(histogram.minNonZeroValue).toBe(107);
    expect(histogram.maxValue).toBe(207);
  });

  it("should generate additional values when correcting after recording", async () => {
    // given
    await using histogram = build({ useWebAssembly: true });
    histogram.reset();
    histogram.recordValue(207);
    histogram.recordValue(207);
    // when
    await using correctedHistogram =
      histogram.copyCorrectedForCoordinatedOmission(100);
    // then
    expect(correctedHistogram.totalCount).toBe(4);
    expect(correctedHistogram.minNonZeroValue).toBe(107);
    expect(correctedHistogram.maxValue).toBe(207);
  });

  it("should not generate additional values when correcting after recording", async () => {
    // given
    await using histogram = build({ useWebAssembly: true });
    histogram.reset();
    histogram.recordValue(207);
    histogram.recordValue(207);
    // when
    await using correctedHistogram =
      histogram.copyCorrectedForCoordinatedOmission(1000);
    // then
    expect(correctedHistogram.totalCount).toBe(2);
    expect(correctedHistogram.minNonZeroValue).toBe(207);
    expect(correctedHistogram.maxValue).toBe(207);
  });
});

describe("Histogram add & substract", () => {
  beforeAll(initWebAssembly);

  it("should add histograms of same size", () => {
    // given
    const histogram = new Int32Histogram(1, Number.MAX_SAFE_INTEGER, 2);
    const histogram2 = new Int32Histogram(1, Number.MAX_SAFE_INTEGER, 2);
    histogram.recordValue(42);
    histogram2.recordValue(158);
    // when
    histogram.add(histogram2);
    // then
    expect(histogram.totalCount).toBe(2);
    expect(histogram.mean).toBe(100);
  });

  it("should add histograms of different sizes & precisions", () => {
    // given
    const histogram = build({
      lowestDiscernibleValue: 1,
      highestTrackableValue: 1024,
      autoResize: true,
      numberOfSignificantValueDigits: 2,
      bitBucketSize: "packed",
      useWebAssembly: true,
    });
    const histogram2 = build({
      lowestDiscernibleValue: 1,
      highestTrackableValue: 1024,
      autoResize: true,
      numberOfSignificantValueDigits: 3,
      bitBucketSize: 32,
      useWebAssembly: true,
    });
    //histogram2.autoResize = true;
    histogram.recordValue(42000);
    histogram2.recordValue(1000);
    // when
    histogram.add(histogram2);
    // then
    expect(histogram.totalCount).toBe(2);
    expect(Math.floor(histogram.mean / 100)).toBe(215);
  });

  it("should add histograms of different sizes", () => {
    // given
    const histogram = new Int32Histogram(1, Number.MAX_SAFE_INTEGER, 2);
    const histogram2 = new Int32Histogram(1, 1024, 2);
    histogram2.autoResize = true;
    histogram.recordValue(42000);
    histogram2.recordValue(1000);
    // when
    histogram.add(histogram2);
    // then
    expect(histogram.totalCount).toBe(2);
    expect(Math.floor(histogram.mean / 100)).toBe(215);
  });

  it("should be equal when another histogram of lower precision is added then subtracted", () => {
    // given
    const histogram = build({ numberOfSignificantValueDigits: 5 });
    const histogram2 = build({ numberOfSignificantValueDigits: 3 });
    histogram.recordValue(100);
    histogram2.recordValue(42000);
    // when
    const before = histogram.summary;
    histogram.add(histogram2);
    histogram.subtract(histogram2);
    // then
    expect(histogram.summary).toStrictEqual(before);
  });

  const wasmBucketSizes = [8, 16, 32, 64, "packed"] as const;
  wasmBucketSizes.forEach((thisSize) => {
    wasmBucketSizes.forEach((otherSize) => {
      it(`should add and subtract a WASM ${otherSize} histogram to/from a WASM ${thisSize} histogram`, () => {
        // given
        const histogram = build({
          bitBucketSize: thisSize,
          useWebAssembly: true,
          numberOfSignificantValueDigits: 3,
        });
        const histogram2 = build({
          bitBucketSize: otherSize,
          useWebAssembly: true,
          numberOfSignificantValueDigits: 3,
        });
        histogram.recordValueWithCount(100, 2);
        histogram2.recordValueWithCount(100, 1);
        histogram2.recordValueWithCount(42000, 1);
        const before = histogram.summary;
        // when
        histogram.add(histogram2);
        // then
        expect(histogram.totalCount).toBe(4);
        expect(histogram.maxValue).toBeGreaterThanOrEqual(42000);
        // when
        histogram.subtract(histogram2);
        // then
        expect(histogram.summary).toStrictEqual(before);
        histogram.destroy();
        histogram2.destroy();
      });
    });
  });

  it("should update percentiles when another histogram of same characteristics is substracted", () => {
    // given
    const histogram = build({ numberOfSignificantValueDigits: 3 });
    const histogram2 = build({ numberOfSignificantValueDigits: 3 });
    histogram.recordValueWithCount(100, 2);
    histogram2.recordValueWithCount(100, 1);
    histogram.recordValueWithCount(200, 2);
    histogram2.recordValueWithCount(200, 1);
    histogram.recordValueWithCount(300, 2);
    histogram2.recordValueWithCount(300, 1);
    // when
    histogram.subtract(histogram2);
    // then
    expect(histogram.getValueAtPercentile(50)).toBe(200);
  });
});

describe("Histogram clearing support", () => {
  beforeAll(initWebAssembly);

  it("should reset data in order to reuse histogram", () => {
    // given
    const histogram = build({
      lowestDiscernibleValue: 1,
      highestTrackableValue: Number.MAX_SAFE_INTEGER,
      numberOfSignificantValueDigits: 5,
      useWebAssembly: true,
    });
    histogram.startTimeStampMsec = 42;
    histogram.endTimeStampMsec = 56;
    histogram.tag = "blabla";
    histogram.recordValue(1000);
    // when
    histogram.reset();
    // then
    expect(histogram.totalCount).toBe(0);
    expect(histogram.startTimeStampMsec).toBe(0);
    expect(histogram.endTimeStampMsec).toBe(0);
    expect(histogram.tag).toBe(NO_TAG);
    expect(histogram.maxValue).toBe(0);
    expect(histogram.minNonZeroValue).toBeGreaterThan(Number.MAX_SAFE_INTEGER);
    expect(histogram.getValueAtPercentile(99.999)).toBe(0);
  });

  it("should behave as new when reseted", () => {
    // given
    const histogram = build({
      lowestDiscernibleValue: 1,
      highestTrackableValue: 15000,
      numberOfSignificantValueDigits: 2,
    });
    const histogram2 = build({
      lowestDiscernibleValue: 1,
      highestTrackableValue: 15000,
      numberOfSignificantValueDigits: 2,
    });
    histogram.recordValue(1);
    histogram.recordValue(100);
    histogram.recordValue(2000);
    histogram.reset();
    // when
    histogram.recordValue(1000);
    histogram2.recordValue(1000);

    // then
    expect(histogram.mean).toBe(histogram2.mean);
  });
});

describe("Histogram scans bounded by recorded min and max", () => {
  beforeAll(initWebAssembly);

  // Reference: the unbounded cumulative scan over every counts array index.
  const bruteForceValueAtPercentile = (
    histogram: JsHistogram,
    percentile: number
  ) => {
    const countAtPercentile = Math.max(
      Math.ceil((Math.min(percentile, 100) / 100) * histogram.totalCount),
      1
    );
    let total = 0;
    for (let i = 0; i < histogram.countsArrayLength; i++) {
      total += histogram.getCountAtIndex(i);
      if (total >= countAtPercentile) {
        const value = histogram.valueFromIndex(i);
        return percentile === 0
          ? histogram.lowestEquivalentValue(value)
          : histogram.highestEquivalentValue(value);
      }
    }
    return 0;
  };

  const percentiles = [0, 0.1, 25, 50, 75, 99, 99.99, 100];

  const variants: { bitBucketSize: 32 | "packed"; useWebAssembly: boolean }[] =
    [
      { bitBucketSize: 32, useWebAssembly: false },
      { bitBucketSize: "packed", useWebAssembly: false },
      { bitBucketSize: 32, useWebAssembly: true },
      { bitBucketSize: "packed", useWebAssembly: true },
    ];

  variants.forEach(({ bitBucketSize, useWebAssembly }) => {
    const label = `${bitBucketSize} (wasm: ${useWebAssembly})`;

    // The JS twin is the oracle for the wasm variants, and is itself checked
    // against the brute force scan. The percentile distribution output goes
    // through the iterators.
    const expectStatsToMatch = (
      histogram: Histogram,
      reference: JsHistogram
    ) => {
      percentiles.forEach((percentile) => {
        const expected = bruteForceValueAtPercentile(reference, percentile);
        expect(reference.getValueAtPercentile(percentile)).toBe(expected);
        expect(histogram.getValueAtPercentile(percentile)).toBe(expected);
      });
      expect(histogram.mean).toBe(reference.mean);
      expect(histogram.outputPercentileDistribution()).toBe(
        reference.outputPercentileDistribution()
      );
    };

    const buildPair = (
      options: Partial<BuildRequest> = {}
    ): [Histogram, JsHistogram] => [
      build({ bitBucketSize, useWebAssembly, ...options }),
      build({
        bitBucketSize,
        useWebAssembly: false,
        ...options,
      }) as JsHistogram,
    ];

    it(`${label} should compute percentiles when only zero values are recorded`, () => {
      const [histogram, reference] = buildPair();
      [histogram, reference].forEach((h) => h.recordValueWithCount(0, 3));
      expect(histogram.totalCount).toBe(3);
      expect(histogram.maxValue).toBe(0);
      expect(histogram.getValueAtPercentile(50)).toBe(0);
      expect(histogram.getValueAtPercentile(100)).toBe(0);
      expectStatsToMatch(histogram, reference);
      histogram.destroy();
    });

    it(`${label} should compute percentiles when zeros and large values are recorded`, () => {
      const [histogram, reference] = buildPair();
      [histogram, reference].forEach((h) => {
        h.recordValueWithCount(0, 5);
        h.recordValue(1000000000000);
        h.recordValue(1000000000001);
        h.recordValue(4000000000000);
      });
      expect(histogram.getValueAtPercentile(50)).toBe(0);
      expect(histogram.getValueAtPercentile(100)).toBeGreaterThanOrEqual(
        4000000000000
      );
      expectStatsToMatch(histogram, reference);
      histogram.destroy();
    });

    it(`${label} should compute percentiles when non zero values below lowestDiscernibleValue sit at index 0`, () => {
      // 300 and 500 are below the unit magnitude mask (511) of
      // lowestDiscernibleValue 1000, so they are counted at index 0 and never
      // update minNonZeroValue.
      const options: Partial<BuildRequest> = {
        lowestDiscernibleValue: 1000,
        highestTrackableValue: 1000000000,
        numberOfSignificantValueDigits: 3,
      };
      const [histogram, reference] = buildPair(options);
      [histogram, reference].forEach((h) => {
        h.recordValue(300);
        h.recordValue(500);
        h.recordValue(20000000);
      });
      expect(histogram.minNonZeroValue).toBeGreaterThan(19000000);
      expect(histogram.getValueAtPercentile(0)).toBe(0);
      expect(histogram.getValueAtPercentile(50)).toBe(511);
      expectStatsToMatch(histogram, reference);
      histogram.destroy();
    });

    it(`${label} should compute percentiles after subtracting the min and max values`, () => {
      const [histogram, reference] = buildPair();
      // (the wasm build has no packed-from-packed subtraction, so the other
      // histogram is always a 32 bit one; the layouts still match)
      const [other, otherReference] = buildPair({ bitBucketSize: 32 });
      [histogram, reference].forEach((h) => {
        h.recordValueWithCount(0, 2);
        h.recordValue(100);
        h.recordValueWithCount(5000, 3);
        h.recordValue(1000000000);
      });
      [other, otherReference].forEach((h) => {
        h.recordValue(100);
        h.recordValue(1000000000);
      });
      histogram.subtract(other);
      reference.subtract(otherReference);
      expect(histogram.totalCount).toBe(5);
      expect(histogram.getValueAtPercentile(100)).toBeGreaterThanOrEqual(5000);
      expect(histogram.getValueAtPercentile(100)).toBeLessThan(5100);
      expectStatsToMatch(histogram, reference);
      histogram.destroy();
      other.destroy();
    });

    it(`${label} should compute percentiles after a decoding roundtrip`, async () => {
      const [histogram, reference] = buildPair();
      [histogram, reference].forEach((h) => {
        h.recordValueWithCount(0, 2);
        h.recordValue(42);
        h.recordValueWithCount(123456789, 7);
      });
      const encoded = await encodeIntoCompressedBase64(histogram);
      const decoded = await decodeFromCompressedBase64(
        encoded,
        bitBucketSize,
        useWebAssembly
      );
      // Decoding re-establishes maxValue from the bucket edges, so the oracle
      // is a decoded JS histogram rather than the original one.
      const decodedReference = (await decodeFromCompressedBase64(
        encoded,
        bitBucketSize,
        false
      )) as JsHistogram;
      percentiles.forEach((percentile) => {
        expect(decoded.getValueAtPercentile(percentile)).toBe(
          reference.getValueAtPercentile(percentile)
        );
      });
      expectStatsToMatch(decoded, decodedReference);
      histogram.destroy();
      decoded.destroy();
    });
  });
});

describe("Histogram bucket boundaries near 2^53", () => {
  beforeAll(initWebAssembly);

  it("should not round 2^k - 1 up to the next bucket", () => {
    // Math.log2(2^k - 1) rounds to k for k >= 49, which used to put those values
    // one bucket too high and double their equivalent value range.
    const histogram = new Int32Histogram(1, Number.MAX_SAFE_INTEGER, 3);
    for (let exponent = 40; exponent <= 53; exponent++) {
      const value = 2 ** exponent - 1;
      // bucket 0 covers up to 2^(subBucketHalfCountMagnitude + 1), each next bucket doubles the range
      const bucketIndex = exponent - 1 - histogram.subBucketHalfCountMagnitude;
      expect(histogram.sizeOfEquivalentValueRange(value)).toBe(
        2 ** bucketIndex
      );
      expect(histogram.lowestEquivalentValue(value)).toBeLessThanOrEqual(value);
      expect(histogram.highestEquivalentValue(value)).toBeGreaterThanOrEqual(
        value
      );
    }
  });

  // Math.log2(2^49 - 1) rounds to 49, which used to make the finest resolvable
  // range 2^49 wide: the configured lowest discernible value itself then fell
  // below unitMagnitudeMask and could never become minNonZeroValue.
  const lowestDiscernibleValue = 2 ** 49 - 1;

  it("should round lowestDiscernibleValue down to a power of two (JS)", () => {
    const histogram = new Int32Histogram(
      lowestDiscernibleValue,
      Number.MAX_SAFE_INTEGER,
      3
    );
    expect(histogram.unitMagnitude).toBe(48);
    histogram.recordValue(lowestDiscernibleValue);
    expect(histogram.minNonZeroValue).toBeGreaterThan(0);
    expect(histogram.minNonZeroValue).toBeLessThanOrEqual(
      lowestDiscernibleValue
    );
  });

  it("should round lowestDiscernibleValue down to a power of two (WASM)", () => {
    const histogram = build({
      lowestDiscernibleValue,
      highestTrackableValue: Number.MAX_SAFE_INTEGER,
      numberOfSignificantValueDigits: 3,
      bitBucketSize: 32,
      useWebAssembly: true,
    });
    histogram.recordValue(lowestDiscernibleValue);
    expect(histogram.minNonZeroValue).toBeGreaterThan(0);
    expect(histogram.minNonZeroValue).toBeLessThanOrEqual(
      lowestDiscernibleValue
    );
    histogram.destroy();
  });
});

describe("WASM histogram count range", () => {
  beforeAll(initWebAssembly);

  [8, 16, 32].forEach((bits) => {
    const max = Math.pow(2, bits) - 1;
    const label = `${bits}-bit`;

    it(`should throw on recordValueWithCount past the ${label} maximum, leaving the histogram unchanged (WASM)`, () => {
      // given
      const histogram = build({
        bitBucketSize: bits,
        useWebAssembly: true,
        numberOfSignificantValueDigits: 3,
      });
      histogram.recordValueWithCount(42, max);
      const before = histogram.summary;
      // when
      const act = () => histogram.recordValueWithCount(42, 1);
      // then
      expect(act).toThrow(`would overflow ${bits}-bit integer count`);
      expect(histogram.summary).toEqual(before);
      expect(histogram.totalCount).toBe(max);
      histogram.destroy();
    });

    it(`should throw on add when the only cell to change would overflow ${label}, leaving the histogram unchanged (WASM)`, () => {
      // given
      const histogram = build({
        bitBucketSize: bits,
        useWebAssembly: true,
        numberOfSignificantValueDigits: 3,
      });
      const other = build({
        bitBucketSize: bits,
        useWebAssembly: true,
        numberOfSignificantValueDigits: 3,
      });
      histogram.recordValueWithCount(42, max - 10);
      other.recordValueWithCount(42, 11);
      const before = histogram.summary;
      // when
      const act = () => histogram.add(other);
      // then
      expect(act).toThrow(`would overflow ${bits}-bit integer count`);
      expect(histogram.summary).toEqual(before);
      histogram.destroy();
      other.destroy();
    });

    it(`should add up to exactly the ${label} maximum (WASM)`, () => {
      // given
      const histogram = build({
        bitBucketSize: bits,
        useWebAssembly: true,
        numberOfSignificantValueDigits: 3,
      });
      const other = build({
        bitBucketSize: bits,
        useWebAssembly: true,
        numberOfSignificantValueDigits: 3,
      });
      histogram.recordValueWithCount(42, max - 10);
      other.recordValueWithCount(42, 10);
      // when
      histogram.add(other);
      // then
      expect(histogram.totalCount).toBe(max);
      histogram.destroy();
      other.destroy();
    });

    it(`should throw on subtract when the only cell to change would underflow ${label}, leaving the histogram unchanged (WASM)`, () => {
      // given
      const histogram = build({
        bitBucketSize: bits,
        useWebAssembly: true,
        numberOfSignificantValueDigits: 3,
      });
      const other = build({
        bitBucketSize: bits,
        useWebAssembly: true,
        numberOfSignificantValueDigits: 3,
      });
      histogram.recordValueWithCount(42, 5);
      other.recordValueWithCount(42, 6);
      const before = histogram.summary;
      // when
      const act = () => histogram.subtract(other);
      // then
      expect(act).toThrow(`would underflow ${bits}-bit integer count`);
      expect(histogram.summary).toEqual(before);
      histogram.destroy();
      other.destroy();
    });
  });

  [8, 16, 32].forEach((bits) => {
    it(`should throw on a negative recordValueWithCount on a ${bits}-bit WASM histogram instead of dropping it`, () => {
      // given
      const histogram = build({
        bitBucketSize: bits,
        useWebAssembly: true,
        numberOfSignificantValueDigits: 3,
      });
      // when
      const act = () => histogram.recordValueWithCount(42, -1);
      // then
      expect(act).toThrow(`would underflow ${bits}-bit integer count`);
      expect(histogram.totalCount).toBe(0);
      histogram.destroy();
    });
  });

  it("should throw on add at a later cell, leaving earlier cells applied and totalCount unchanged (8-bit WASM)", () => {
    // given
    const histogram = build({
      bitBucketSize: 8,
      useWebAssembly: true,
      numberOfSignificantValueDigits: 3,
    });
    const other = build({
      bitBucketSize: 8,
      useWebAssembly: true,
      numberOfSignificantValueDigits: 3,
    });
    histogram.recordValueWithCount(42, 255);
    other.recordValueWithCount(1, 5);
    other.recordValueWithCount(42, 1);
    // when
    const act = () => histogram.add(other);
    // then
    expect(act).toThrow("would overflow 8-bit integer count");
    // non-zero counts are [index, count, ...] pairs in index order: value 1 (5) then value 42 (255)
    const counts = Array.from(histogram.getNonZeroCounts()).filter(
      (_, i) => i % 2 === 1
    );
    expect(counts).toEqual([5, 255]);
    expect(histogram.totalCount).toBe(255);
    histogram.destroy();
    other.destroy();
  });

  it("should throw on subtract when the 64-bit result would underflow, leaving the histogram unchanged (WASM)", () => {
    // given
    const histogram = build({
      bitBucketSize: 64,
      useWebAssembly: true,
      numberOfSignificantValueDigits: 3,
    });
    const other = build({
      bitBucketSize: 64,
      useWebAssembly: true,
      numberOfSignificantValueDigits: 3,
    });
    histogram.recordValueWithCount(42, 5);
    other.recordValueWithCount(42, 6);
    const before = histogram.summary;
    // when
    const act = () => histogram.subtract(other);
    // then
    expect(act).toThrow("would underflow 64-bit integer count");
    expect(histogram.summary).toEqual(before);
    histogram.destroy();
    other.destroy();
  });

  it("should throw on a negative recordValueWithCount on a 64-bit WASM histogram instead of dropping it", () => {
    // given
    const histogram = build({
      bitBucketSize: 64,
      useWebAssembly: true,
      numberOfSignificantValueDigits: 3,
    });
    // when
    const act = () => histogram.recordValueWithCount(42, -3);
    // then
    expect(act).toThrow("would underflow 64-bit integer count");
    expect(histogram.totalCount).toBe(0);
    histogram.destroy();
  });

  it("should keep 64-bit WASM histograms unbounded by the 32-bit maximum", () => {
    // given
    const histogram = build({
      bitBucketSize: 64,
      useWebAssembly: true,
      numberOfSignificantValueDigits: 3,
    });
    // when
    histogram.recordValueWithCount(42, 4294967295);
    histogram.recordValueWithCount(42, 4294967295);
    // then
    expect(histogram.totalCount).toBe(8589934590);
    histogram.destroy();
  });
});

describe("WASM histogram add across a wide counts range", () => {
  beforeAll(initWebAssembly);

  [8, 16, 32].forEach((bits) => {
    const max = Math.pow(2, bits) - 1;

    it(`should throw on add when a cell in the middle of a vectorised block range would overflow ${bits}-bit (WASM)`, () => {
      // given
      const histogram = build({
        bitBucketSize: bits,
        useWebAssembly: true,
        numberOfSignificantValueDigits: 3,
      });
      const other = build({
        bitBucketSize: bits,
        useWebAssembly: true,
        numberOfSignificantValueDigits: 3,
      });
      for (let v = 1000; v < 200000; v += 997) {
        other.recordValueWithCount(v, 1);
      }
      other.recordValueWithCount(100000, 1);
      histogram.recordValueWithCount(100000, max);
      // when
      const act = () => histogram.add(other);
      // then
      expect(act).toThrow(`would overflow ${bits}-bit integer count`);
      expect(histogram.totalCount).toBe(max);
      histogram.destroy();
      other.destroy();
    });

    it(`should add a wide range without overflow up to the ${bits}-bit maximum (WASM)`, () => {
      // given
      const histogram = build({
        bitBucketSize: bits,
        useWebAssembly: true,
        numberOfSignificantValueDigits: 3,
      });
      const other = build({
        bitBucketSize: bits,
        useWebAssembly: true,
        numberOfSignificantValueDigits: 3,
      });
      let expected = 0;
      for (let v = 1000; v < 200000; v += 997) {
        other.recordValueWithCount(v, 1);
        expected++;
      }
      other.recordValueWithCount(100000, 1);
      expected++;
      histogram.recordValueWithCount(100000, max - 1);
      // when
      histogram.add(other);
      // then
      expect(histogram.totalCount).toBe(expected + max - 1);
      histogram.destroy();
      other.destroy();
    });
  });
});
