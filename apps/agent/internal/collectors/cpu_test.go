package collectors

import (
	"encoding/binary"
	"math"
	"testing"
	"time"
)

type fakeWindowsCPUProvider struct {
	systemSequence    []winCPUTimes
	processorSequence [][]winCPUTimes
	systemIndex       int
	processorIndex    int
	static            windowsCPUStatic
	sleeps            []time.Duration
	systemErr         error
	processorErr      error
}

func (provider *fakeWindowsCPUProvider) SystemTimes() (winCPUTimes, error) {
	if provider.systemErr != nil {
		return winCPUTimes{}, provider.systemErr
	}
	if len(provider.systemSequence) == 0 {
		return winCPUTimes{}, nil
	}
	index := provider.systemIndex
	if index >= len(provider.systemSequence) {
		index = len(provider.systemSequence) - 1
	}
	provider.systemIndex++
	return provider.systemSequence[index], nil
}

func (provider *fakeWindowsCPUProvider) ProcessorTimes() ([]winCPUTimes, error) {
	if provider.processorErr != nil {
		return nil, provider.processorErr
	}
	if len(provider.processorSequence) == 0 {
		return nil, nil
	}
	index := provider.processorIndex
	if index >= len(provider.processorSequence) {
		index = len(provider.processorSequence) - 1
	}
	provider.processorIndex++
	return provider.processorSequence[index], nil
}

func (provider *fakeWindowsCPUProvider) StaticInfo() windowsCPUStatic {
	return provider.static
}

func (provider *fakeWindowsCPUProvider) Sleep(duration time.Duration) {
	provider.sleeps = append(provider.sleeps, duration)
}

func cpuTestIntPointer(value int) *int           { return &value }
func cpuTestFloatPointer(value float64) *float64 { return &value }

func TestWindowsCPUFirstSampleMeasuresRealInterval(t *testing.T) {
	provider := &fakeWindowsCPUProvider{
		systemSequence: []winCPUTimes{
			{User: 100, Kernel: 150, Idle: 50},
			{User: 200, Kernel: 350, Idle: 150},
		},
		processorSequence: [][]winCPUTimes{
			{{User: 10, Kernel: 20, Idle: 10}, {User: 5, Kernel: 10, Idle: 10}},
			{{User: 30, Kernel: 60, Idle: 30}, {User: 15, Kernel: 30, Idle: 30}},
		},
		static: windowsCPUStatic{
			LogicalCores:  2,
			PhysicalCores: cpuTestIntPointer(1),
			FrequencyMhz:  cpuTestFloatPointer(3600),
		},
	}
	collector := &windowsCPUCollector{}
	sample, err := collector.collect(provider)
	if err != nil {
		t.Fatal(err)
	}
	if len(provider.sleeps) != 1 || provider.sleeps[0] != windowsCPUPrimeInterval {
		t.Fatalf("first sample must measure over a bounded real interval, sleeps = %v", provider.sleeps)
	}
	if math.Abs(sample.UsagePct-66.6666667) > 0.001 {
		t.Fatalf("first usage = %v, want ~66.67 (never a fake zero)", sample.UsagePct)
	}
	if math.Abs(sample.UserPct-33.3333333) > 0.001 || math.Abs(sample.SystemPct-33.3333333) > 0.001 || math.Abs(sample.IdlePct-33.3333333) > 0.001 {
		t.Fatalf("first percentages wrong: %+v", sample)
	}
	if sample.IowaitPct != 0 || sample.StealPct != 0 {
		t.Fatalf("iowait/steal must be zero: %+v", sample)
	}
	if sample.Load1 != nil || sample.Load5 != nil || sample.Load15 != nil {
		t.Fatalf("load averages must be nil on Windows: %+v", sample)
	}
	if len(sample.PerCorePct) != 2 || sample.PerCorePct[0] == nil || math.Abs(*sample.PerCorePct[0]-66.6666667) > 0.001 {
		t.Fatalf("per-core values wrong: %#v", sample.PerCorePct)
	}
	if sample.PerCorePct[1] == nil || math.Abs(*sample.PerCorePct[1]-33.3333333) > 0.001 {
		t.Fatalf("second core percentage wrong: %#v", sample.PerCorePct[1])
	}
	if sample.PhysicalCores == nil || *sample.PhysicalCores != 1 || sample.LogicalCores != 2 {
		t.Fatalf("core counts wrong: %+v", sample)
	}
	if sample.FrequencyMhz == nil || *sample.FrequencyMhz != 3600 {
		t.Fatalf("frequency wrong: %+v", sample.FrequencyMhz)
	}
}

func TestWindowsCPUSecondSampleAndCounterReset(t *testing.T) {
	provider := &fakeWindowsCPUProvider{
		systemSequence: []winCPUTimes{
			{User: 100, Kernel: 150, Idle: 50},
			{User: 200, Kernel: 350, Idle: 150},
			{User: 250, Kernel: 425, Idle: 175},
			{User: 5, Kernel: 10, Idle: 5},
			{User: 5, Kernel: 10, Idle: 5},
			{User: 55, Kernel: 110, Idle: 55},
		},
		processorSequence: [][]winCPUTimes{
			{{User: 10, Kernel: 20, Idle: 10}},
			{{User: 30, Kernel: 60, Idle: 30}},
			{{User: 40, Kernel: 80, Idle: 40}},
			{{User: 1, Kernel: 2, Idle: 1}},
			{{User: 1, Kernel: 2, Idle: 1}},
			{{User: 11, Kernel: 22, Idle: 11}},
		},
		static: windowsCPUStatic{LogicalCores: 1},
	}
	collector := &windowsCPUCollector{}
	if _, err := collector.collect(provider); err != nil {
		t.Fatal(err)
	}
	second, err := collector.collect(provider)
	if err != nil {
		t.Fatal(err)
	}
	if math.Abs(second.UsagePct-80) > 0.001 || math.Abs(second.UserPct-40) > 0.001 || math.Abs(second.IdlePct-20) > 0.001 {
		t.Fatalf("second sample wrong: %+v", second)
	}
	if len(second.PerCorePct) != 1 || second.PerCorePct[0] == nil || math.Abs(*second.PerCorePct[0]-66.6666667) > 0.001 {
		t.Fatalf("second per-core wrong: %#v", second.PerCorePct)
	}
	if len(provider.sleeps) != 1 {
		t.Fatalf("second sample must not sleep again: %v", provider.sleeps)
	}
	reset, err := collector.collect(provider)
	if err != nil {
		t.Fatal(err)
	}
	if len(provider.sleeps) != 2 || provider.sleeps[1] != windowsCPUPrimeInterval {
		t.Fatalf("counter reset must re-prime with a real interval: %v", provider.sleeps)
	}
	if math.Abs(reset.UsagePct-66.6666667) > 0.001 {
		t.Fatalf("reset sample should reflect fresh interval, got %v", reset.UsagePct)
	}
	if len(reset.PerCorePct) != 1 || reset.PerCorePct[0] == nil || math.Abs(*reset.PerCorePct[0]-66.6666667) > 0.001 {
		t.Fatalf("reset per-core sample wrong: %#v", reset.PerCorePct)
	}
}

func TestWindowsCPUZeroDeltaRebaselinesWithoutFakeZero(t *testing.T) {
	provider := &fakeWindowsCPUProvider{
		systemSequence: []winCPUTimes{
			{User: 100, Kernel: 150, Idle: 50},
			{User: 200, Kernel: 350, Idle: 150},
			{User: 200, Kernel: 350, Idle: 150}, // no counter movement
			{User: 200, Kernel: 350, Idle: 150},
			{User: 250, Kernel: 450, Idle: 200},
		},
		processorSequence: [][]winCPUTimes{
			{{User: 10, Kernel: 20, Idle: 10}},
			{{User: 20, Kernel: 40, Idle: 20}},
			{{User: 20, Kernel: 40, Idle: 20}},
			{{User: 20, Kernel: 40, Idle: 20}},
			{{User: 30, Kernel: 60, Idle: 30}},
		},
		static: windowsCPUStatic{LogicalCores: 1},
	}
	collector := &windowsCPUCollector{}
	if _, err := collector.collect(provider); err != nil {
		t.Fatal(err)
	}
	sample, err := collector.collect(provider)
	if err != nil {
		t.Fatal(err)
	}
	if len(provider.sleeps) != 2 {
		t.Fatalf("zero delta should trigger a bounded fresh measurement: %v", provider.sleeps)
	}
	if math.Abs(sample.UsagePct-66.6666667) > 0.001 {
		t.Fatalf("rebaselined usage = %v, want ~66.67", sample.UsagePct)
	}
}

func TestWindowsCPUInvalidIntervalReturnsError(t *testing.T) {
	provider := &fakeWindowsCPUProvider{
		systemSequence: []winCPUTimes{{User: 100, Kernel: 150, Idle: 50}},
		static:         windowsCPUStatic{LogicalCores: 1},
	}
	collector := &windowsCPUCollector{}
	if _, err := collector.collect(provider); err == nil {
		t.Fatal("expected an error when CPU counters never advance")
	}
	if len(provider.sleeps) != 2 || provider.sleeps[0] != windowsCPUPrimeInterval || provider.sleeps[1] != windowsCPURetryInterval {
		t.Fatalf("bounded retries wrong: %v", provider.sleeps)
	}
	if collector.primed {
		t.Fatal("failed first sample must not prime the collector")
	}
}

func TestWindowsCPUProcessorErrorAndCoreResetAreNonFatal(t *testing.T) {
	provider := &fakeWindowsCPUProvider{
		systemSequence: []winCPUTimes{
			{User: 100, Kernel: 150, Idle: 50},
			{User: 200, Kernel: 350, Idle: 150},
			{User: 250, Kernel: 425, Idle: 175},
		},
		processorErr: collectorError("processor info unavailable"),
		static:       windowsCPUStatic{LogicalCores: 2},
	}
	collector := &windowsCPUCollector{}
	first, err := collector.collect(provider)
	if err != nil {
		t.Fatal(err)
	}
	if first.PerCorePct == nil || len(first.PerCorePct) != 0 {
		t.Fatalf("per-core should be an empty non-nil slice: %#v", first.PerCorePct)
	}
	if math.Abs(first.UsagePct-66.6666667) > 0.001 {
		t.Fatalf("aggregate usage should still work: %v", first.UsagePct)
	}

	coreProvider := &fakeWindowsCPUProvider{
		systemSequence: []winCPUTimes{
			{User: 100, Kernel: 150, Idle: 50},
			{User: 200, Kernel: 350, Idle: 150},
			{User: 250, Kernel: 425, Idle: 175},
		},
		processorSequence: [][]winCPUTimes{
			{{User: 100, Kernel: 200, Idle: 100}, {User: 100, Kernel: 200, Idle: 100}},
			{{User: 110, Kernel: 220, Idle: 110}, {User: 110, Kernel: 220, Idle: 110}},
			{{User: 120, Kernel: 240, Idle: 120}, {User: 10, Kernel: 20, Idle: 10}}, // second core reset
		},
		static: windowsCPUStatic{LogicalCores: 2},
	}
	collector = &windowsCPUCollector{}
	if _, err := collector.collect(coreProvider); err != nil {
		t.Fatal(err)
	}
	second, err := collector.collect(coreProvider)
	if err != nil {
		t.Fatal(err)
	}
	if len(second.PerCorePct) != 2 || second.PerCorePct[0] == nil || math.Abs(*second.PerCorePct[0]-66.6666667) > 0.001 {
		t.Fatalf("first core should be reported: %#v", second.PerCorePct)
	}
	if second.PerCorePct[1] != nil {
		t.Fatalf("reset core must be nil rather than a misleading zero: %#v", second.PerCorePct)
	}
}

func TestNormalizeWinCPUTimesAndPercentages(t *testing.T) {
	normalized := normalizeWinCPUTimes(winCPUTimes{User: 7, Kernel: 100, Idle: 40})
	if normalized.User != 7 || normalized.System != 60 || normalized.Idle != 40 {
		t.Fatalf("normalized = %+v", normalized)
	}
	anomaly := normalizeWinCPUTimes(winCPUTimes{User: 7, Kernel: 10, Idle: 20})
	if anomaly.User != 7 || anomaly.System != 0 || anomaly.Idle != 10 {
		t.Fatalf("anomaly normalized = %+v", anomaly)
	}
	if _, ok := winCPUSampleDelta(winCPUSample{User: 10}, winCPUSample{User: 9}); ok {
		t.Fatal("decreasing counters must not produce a delta")
	}
	if _, _, _, _, ok := winCPUPercentages(winCPUSample{}); ok {
		t.Fatal("empty delta must not produce percentages")
	}
	usage, user, system, idle, ok := winCPUPercentages(winCPUSample{User: 100, System: 100, Idle: 300})
	if !ok || usage != 40 || user != 20 || system != 20 || idle != 60 {
		t.Fatalf("percentages = %v %v %v %v %v", usage, user, system, idle, ok)
	}
	if clampWindowsCPUInterval(time.Millisecond) != windowsCPUMinInterval {
		t.Fatal("short intervals must be clamped upward")
	}
	if clampWindowsCPUInterval(time.Second) != windowsCPUMaxInterval {
		t.Fatal("long intervals must be clamped downward")
	}
}

func TestParseWindowsLogicalProcessors(t *testing.T) {
	// One RelationProcessorCore record with two processor groups (2 + 1 logical
	// processors) followed by a RelationCache record that must be skipped.
	raw := make([]byte, 64+16)
	record := raw[:64]
	binary.LittleEndian.PutUint32(record[0:], 0)  // RelationProcessorCore
	binary.LittleEndian.PutUint32(record[4:], 64) // Size
	binary.LittleEndian.PutUint16(record[30:], 2) // GroupCount
	binary.LittleEndian.PutUint64(record[32:], 0b1010)
	binary.LittleEndian.PutUint64(record[48:], 0b1)
	other := raw[64:]
	binary.LittleEndian.PutUint32(other[0:], 3) // RelationCache
	binary.LittleEndian.PutUint32(other[4:], 16)
	physical, logical := parseWindowsLogicalProcessors(raw, 8)
	if physical != 1 || logical != 3 {
		t.Fatalf("physical=%d logical=%d, want 1 and 3", physical, logical)
	}
	if truncatedPhysical, truncatedLogical := parseWindowsLogicalProcessors(raw[:20], 8); truncatedPhysical != 0 || truncatedLogical != 0 {
		t.Fatalf("truncated buffer should not parse records: %d %d", truncatedPhysical, truncatedLogical)
	}
	if physical, logical := parseWindowsLogicalProcessors(raw, 3); physical != 0 || logical != 0 {
		t.Fatalf("invalid pointer size should return zero counts: %d %d", physical, logical)
	}
}
