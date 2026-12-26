package collectors

import (
	"math"
	"strconv"
	"strings"
	"testing"
)

func TestClassifyPDHStatus(t *testing.T) {
	cases := []struct {
		status uint32
		want   pdhStatusClass
	}{
		{pdhAccessDenied, pdhStatusPermission},
		{5, pdhStatusPermission},
		{0x80070005, pdhStatusPermission},
		{pdhCStatusNoObject, pdhStatusUnsupported},
		{pdhCStatusNoCounter, pdhStatusUnsupported},
		{pdhCStatusNoCounterName, pdhStatusUnsupported},
		{pdhCStatusBadCounterName, pdhStatusUnsupported},
		{pdhFunctionNotFound, pdhStatusUnsupported},
		{pdhInvalidPath, pdhStatusUnsupported},
		{pdhNotImplemented, pdhStatusUnsupported},
		{pdhCStatusNoMachine, pdhStatusUnsupported},
		{pdhCannotConnectMachine, pdhStatusUnsupported},
		{pdhInvalidInstance, pdhStatusUnsupported},
		{pdhInvalidHandle, pdhStatusFatal},
		{pdhInvalidArgument, pdhStatusFatal},
		{pdhInvalidBuffer, pdhStatusFatal},
		{pdhInsufficientBuffer, pdhStatusFatal},
		{pdhMemoryAllocationFailure, pdhStatusFatal},
		{pdhNoData, pdhStatusTransient},
		{pdhCStatusNoInstance, pdhStatusTransient},
		{pdhCStatusInvalidData, pdhStatusTransient},
		{pdhInvalidData, pdhStatusTransient},
		{pdhCalcNegativeDenominator, pdhStatusTransient},
		{pdhCalcNegativeTimebase, pdhStatusTransient},
		{pdhCalcNegativeValue, pdhStatusTransient},
		{pdhRetry, pdhStatusTransient},
		{pdhMoreData, pdhStatusTransient},
		{0x12345678, pdhStatusTransient},
	}
	for _, testCase := range cases {
		if got := classifyPDHStatus(testCase.status); got != testCase.want {
			t.Errorf("classifyPDHStatus(0x%08X) = %d, want %d", testCase.status, got, testCase.want)
		}
	}
}

func TestWindowsPDHCounterPathsAreEnglishAndPhysicalOnly(t *testing.T) {
	expected := []string{
		`\PhysicalDisk(*)\Disk Read Bytes/sec`,
		`\PhysicalDisk(*)\Disk Write Bytes/sec`,
		`\PhysicalDisk(*)\Disk Reads/sec`,
		`\PhysicalDisk(*)\Disk Writes/sec`,
		`\PhysicalDisk(*)\% Disk Time`,
		`\PhysicalDisk(*)\Avg. Disk sec/Read`,
		`\PhysicalDisk(*)\Avg. Disk sec/Write`,
		`\PhysicalDisk(*)\Current Disk Queue Length`,
	}
	if int(pdhCounterCount) != len(expected) {
		t.Fatalf("counter count = %d, want %d", pdhCounterCount, len(expected))
	}
	seen := make(map[string]struct{}, len(expected))
	for index, path := range expected {
		if got := windowsPDHCounterPath(windowsDiskPDHCounter(index)); got != path {
			t.Fatalf("counter %d path = %q, want %q", index, got, path)
		}
		if strings.Contains(path, "LogicalDisk") {
			t.Fatalf("logical disk path would double count: %q", path)
		}
		if _, duplicate := seen[path]; duplicate {
			t.Fatalf("duplicate counter path %q", path)
		}
		seen[path] = struct{}{}
	}
	if got := windowsPDHCounterPath(windowsDiskPDHCounter(-1)); got != "" {
		t.Fatalf("negative counter path = %q", got)
	}
	if got := windowsPDHCounterPath(pdhCounterCount); got != "" {
		t.Fatalf("out of range counter path = %q", got)
	}
}

func TestPDHFormattedValueStatusesAndConversions(t *testing.T) {
	for _, status := range []uint32{pdhCStatusValidData, pdhCStatusNewData} {
		if value, ok := pdhFormattedValue(status, 12.5); !ok || value != 12.5 {
			t.Fatalf("status 0x%08X should be valid: value=%v ok=%v", status, value, ok)
		}
	}
	for _, status := range []uint32{
		pdhCStatusNoInstance, pdhCStatusNoCounter, pdhCStatusInvalidData,
		pdhInvalidData, pdhCalcNegativeValue, 0xFFFFFFFF,
	} {
		if _, ok := pdhFormattedValue(status, 12.5); ok {
			t.Fatalf("status 0x%08X must be rejected", status)
		}
	}
	for _, value := range []float64{math.NaN(), math.Inf(1), math.Inf(-1)} {
		if _, ok := pdhFormattedValue(pdhCStatusValidData, value); ok {
			t.Fatalf("non-finite value %v must be rejected", value)
		}
	}

	if value, ok := pdhCounterValue(pdhCounterPercentDiskTime, pdhCStatusValidData, 150); !ok || value != 100 {
		t.Fatalf("percent clamp high = %v ok=%v", value, ok)
	}
	if value, ok := pdhCounterValue(pdhCounterPercentDiskTime, pdhCStatusValidData, -3); !ok || value != 0 {
		t.Fatalf("percent clamp low = %v ok=%v", value, ok)
	}
	if _, ok := pdhCounterValue(pdhCounterPercentDiskTime, pdhCStatusInvalidData, 10); ok {
		t.Fatal("percent invalid status must be rejected")
	}
	if value, ok := pdhCounterValue(pdhCounterAvgReadSec, pdhCStatusNewData, 0.005); !ok || math.Abs(value-5) > 0.0001 {
		t.Fatalf("read latency conversion = %v ok=%v", value, ok)
	}
	if value, ok := pdhCounterValue(pdhCounterAvgWriteSec, pdhCStatusValidData, 0.5); !ok || math.Abs(value-500) > 0.0001 {
		t.Fatalf("write latency conversion = %v ok=%v", value, ok)
	}
	if _, ok := pdhCounterValue(pdhCounterAvgReadSec, pdhCStatusValidData, -0.1); ok {
		t.Fatal("negative latency must be rejected")
	}
	if _, ok := pdhCounterValue(pdhCounterAvgWriteSec, pdhCStatusValidData, math.MaxFloat64); ok {
		t.Fatal("overflowing latency must be rejected")
	}
	if value, ok := pdhCounterValue(pdhCounterReadBytesSec, pdhCStatusValidData, 0); !ok || value != 0 {
		t.Fatalf("zero rate should be valid: %v ok=%v", value, ok)
	}
	if _, ok := pdhCounterValue(pdhCounterReadBytesSec, pdhCStatusValidData, -1); ok {
		t.Fatal("negative rate must be rejected")
	}
	if _, ok := pdhCounterValue(pdhCounterQueueLength, pdhCStatusValidData, -1); ok {
		t.Fatal("negative queue length must be rejected")
	}
}

func TestWindowsDiskDeviceFromPDHInstance(t *testing.T) {
	valid := map[string]string{
		"0 C: D:":      "PhysicalDrive0",
		"0":            "PhysicalDrive0",
		"  12  E:  ":   "PhysicalDrive12",
		"007 F:":       "PhysicalDrive7",
		"65535 X:":     "PhysicalDrive65535",
		"\x010 C: D:":  "PhysicalDrive0",
		"1\tC: D:\x7f": "PhysicalDrive1",
	}
	for input, want := range valid {
		got, ok := windowsDiskDeviceFromPDHInstance(input)
		if !ok || got != want {
			t.Errorf("windowsDiskDeviceFromPDHInstance(%q) = %q (ok=%v), want %q", input, got, ok, want)
		}
	}
	invalid := []string{
		"", "   ", "_Total", "_total", " _Total ", "65536 X:", "abc", "0abc",
		"-1", "+1", "1.5", "PhysicalDrive0", "C: D:", "\x01",
	}
	for _, input := range invalid {
		if got, ok := windowsDiskDeviceFromPDHInstance(input); ok {
			t.Errorf("windowsDiskDeviceFromPDHInstance(%q) = %q, want rejected", input, got)
		}
	}
	if first, ok := windowsDiskDeviceFromPDHInstance("0 C: D:"); !ok {
		t.Fatal("expected valid instance")
	} else if second, ok := windowsDiskDeviceFromPDHInstance("0"); !ok || first != second {
		t.Fatalf("spellings map inconsistently: %q vs %q", first, second)
	}
	if _, ok := windowsPhysicalDriveNumber("PhysicalDrive42"); !ok {
		t.Fatal("PhysicalDrive42 should parse")
	}
	if _, ok := windowsPhysicalDriveNumber("PhysicalDriveX"); ok {
		t.Fatal("non-numeric drive should not parse")
	}
}

func TestMergeWindowsPDHCounterSamples(t *testing.T) {
	samples := []pdhCounterSample{
		{counter: pdhCounterReadBytesSec, items: []pdhFormattedItem{
			{instance: "_Total", status: pdhCStatusValidData, value: 999999},
			{instance: "0 C: D:", status: pdhCStatusValidData, value: 1000},
			{instance: "1 E:", status: pdhCStatusValidData, value: 500},
			{instance: "0", status: pdhCStatusValidData, value: 777},
			{instance: "bogus", status: pdhCStatusValidData, value: 42},
		}},
		{counter: pdhCounterWriteBytesSec, items: []pdhFormattedItem{
			{instance: "0 C: D:", status: pdhCStatusNewData, value: 2000},
			{instance: "1 E:", status: pdhCStatusNoInstance, value: 12345},
			{instance: "_Total", status: pdhCStatusValidData, value: 999999},
		}},
		{counter: pdhCounterReadsSec, items: []pdhFormattedItem{
			{instance: "0 C: D:", status: pdhCStatusValidData, value: 10},
			{instance: "1 E:", status: pdhCStatusValidData, value: 20},
		}},
		{counter: pdhCounterWritesSec, items: []pdhFormattedItem{
			{instance: "0 C: D:", status: pdhCStatusValidData, value: 5},
			{instance: "1 E:", status: pdhCStatusValidData, value: 15},
		}},
		{counter: pdhCounterPercentDiskTime, items: []pdhFormattedItem{
			{instance: "0 C: D:", status: pdhCStatusValidData, value: 150},
			{instance: "1 E:", status: pdhCStatusValidData, value: 0},
		}},
		{counter: pdhCounterAvgReadSec, items: []pdhFormattedItem{
			{instance: "0 C: D:", status: pdhCStatusValidData, value: 0.002},
			{instance: "0", status: pdhCStatusValidData, value: 9},
			{instance: "1 E:", status: pdhCStatusValidData, value: 0.010},
		}},
		{counter: pdhCounterAvgWriteSec, items: []pdhFormattedItem{
			{instance: "0 C: D:", status: pdhCStatusValidData, value: 0.004},
			{instance: "1 E:", status: pdhCStatusValidData, value: 0.020},
		}},
		{counter: pdhCounterQueueLength, items: []pdhFormattedItem{
			{instance: "0 C: D:", status: pdhCStatusValidData, value: 3},
			{instance: "1 E:", status: pdhCStatusValidData, value: 0},
		}},
	}
	metrics := mergeWindowsPDHCounterSamples(samples)
	if len(metrics) != 2 {
		t.Fatalf("metrics = %d, want 2: %+v", len(metrics), metrics)
	}
	if metrics[0].device != "PhysicalDrive0" || metrics[1].device != "PhysicalDrive1" {
		t.Fatalf("device order/mapping wrong: %+v", metrics)
	}
	zero := metrics[0]
	if zero.readBytesPerSec == nil || *zero.readBytesPerSec != 1000 {
		t.Fatalf("drive0 read bps = %v (duplicate/_Total filtered)", zero.readBytesPerSec)
	}
	if zero.writeBytesPerSec == nil || *zero.writeBytesPerSec != 2000 ||
		zero.readOpsPerSec == nil || *zero.readOpsPerSec != 10 ||
		zero.writeOpsPerSec == nil || *zero.writeOpsPerSec != 5 {
		t.Fatalf("drive0 rates wrong: %+v", zero)
	}
	if zero.utilizationPct == nil || *zero.utilizationPct != 100 {
		t.Fatalf("drive0 utilization = %v", zero.utilizationPct)
	}
	if zero.readLatencyMs == nil || math.Abs(*zero.readLatencyMs-2) > 0.0001 ||
		zero.writeLatencyMs == nil || math.Abs(*zero.writeLatencyMs-4) > 0.0001 {
		t.Fatalf("drive0 latency wrong: read=%v write=%v", zero.readLatencyMs, zero.writeLatencyMs)
	}
	if zero.queueLength == nil || *zero.queueLength != 3 {
		t.Fatalf("drive0 queue = %v", zero.queueLength)
	}

	one := metrics[1]
	if one.readBytesPerSec == nil || *one.readBytesPerSec != 500 {
		t.Fatalf("drive1 read bps = %v", one.readBytesPerSec)
	}
	if one.writeBytesPerSec != nil {
		t.Fatalf("drive1 invalid write counter must stay nil, got %v", *one.writeBytesPerSec)
	}
	if one.readOpsPerSec == nil || *one.readOpsPerSec != 20 ||
		one.writeOpsPerSec == nil || *one.writeOpsPerSec != 15 {
		t.Fatalf("drive1 ops wrong: %+v", one)
	}
	if one.utilizationPct == nil || *one.utilizationPct != 0 {
		t.Fatalf("drive1 valid zero utilization = %v", one.utilizationPct)
	}
	if one.readLatencyMs == nil || math.Abs(*one.readLatencyMs-10) > 0.0001 ||
		one.writeLatencyMs == nil || math.Abs(*one.writeLatencyMs-20) > 0.0001 {
		t.Fatalf("drive1 latency wrong: read=%v write=%v", one.readLatencyMs, one.writeLatencyMs)
	}
	if one.queueLength == nil || *one.queueLength != 0 {
		t.Fatalf("drive1 queue = %v", one.queueLength)
	}
}

func TestMergeWindowsPDHCounterSamplesPresenceAndDuplicateFields(t *testing.T) {
	metrics := mergeWindowsPDHCounterSamples([]pdhCounterSample{
		{counter: pdhCounterReadBytesSec, items: []pdhFormattedItem{
			{instance: "0 C: D:", status: pdhCStatusValidData, value: 10},
		}},
		{counter: pdhCounterPercentDiskTime, items: []pdhFormattedItem{
			{instance: "0", status: pdhCStatusValidData, value: 25},
		}},
		{counter: pdhCounterQueueLength, items: []pdhFormattedItem{
			{instance: "1 E:", status: pdhCStatusInvalidData, value: 99},
		}},
		{counter: pdhCounterWriteBytesSec, items: []pdhFormattedItem{
			{instance: "_Total", status: pdhCStatusValidData, value: 500},
		}},
	})
	if len(metrics) != 2 {
		t.Fatalf("metrics = %+v, want 2 devices (duplicate merged, invalid kept present)", metrics)
	}
	if metrics[0].device != "PhysicalDrive0" || metrics[0].readBytesPerSec == nil || *metrics[0].readBytesPerSec != 10 ||
		metrics[0].utilizationPct == nil || *metrics[0].utilizationPct != 25 {
		t.Fatalf("merged duplicate device = %+v", metrics[0])
	}
	if metrics[1].device != "PhysicalDrive1" || metrics[1].queueLength != nil {
		t.Fatalf("invalid status must not populate queue: %+v", metrics[1])
	}
	if custom := mergeWindowsPDHCounterSamples(nil); len(custom) != 0 {
		t.Fatalf("empty input produced %+v", custom)
	}
}

func TestWindowsPDHAggregatorDeriveRatesCumulativeLatencyQueue(t *testing.T) {
	aggregator := &windowsPDHAggregator{}
	aggregator.resetBaseline(1_000)
	model := "  " + strings.Repeat("M", 300) + "  "
	samples := aggregator.derive(1_200, []windowsDiskPDHMetrics{{
		device:           "PhysicalDrive0",
		readBytesPerSec:  floatPtr(1000),
		writeBytesPerSec: floatPtr(2000),
		readOpsPerSec:    floatPtr(10),
		writeOpsPerSec:   floatPtr(5),
		utilizationPct:   floatPtr(25),
		readLatencyMs:    floatPtr(2),
		writeLatencyMs:   floatPtr(4),
		queueLength:      floatPtr(3),
	}}, func(device string) *string {
		if device != "PhysicalDrive0" {
			t.Fatalf("unexpected model lookup device %q", device)
		}
		return &model
	})
	if len(samples) != 1 {
		t.Fatalf("samples = %+v", samples)
	}
	sample := samples[0]
	if sample.Device != "PhysicalDrive0" || sample.ReadBps == nil || *sample.ReadBps != 1000 ||
		sample.WriteBps == nil || *sample.WriteBps != 2000 {
		t.Fatalf("rate fields wrong: %+v", sample)
	}
	if sample.ReadBytes != 200 || sample.WriteBytes != 400 || sample.ReadOps != 2 || sample.WriteOps != 1 {
		t.Fatalf("cumulative integration wrong: %+v", sample)
	}
	if sample.UtilizationPct == nil || *sample.UtilizationPct != 25 {
		t.Fatalf("utilization = %v", sample.UtilizationPct)
	}
	if sample.ReadIops == nil || *sample.ReadIops != 10 || sample.WriteIops == nil || *sample.WriteIops != 5 {
		t.Fatalf("iops wrong: read=%v write=%v", sample.ReadIops, sample.WriteIops)
	}
	if sample.ReadLatencyMs == nil || *sample.ReadLatencyMs != 2 ||
		sample.WriteLatencyMs == nil || *sample.WriteLatencyMs != 4 {
		t.Fatalf("split latency wrong: read=%v write=%v", sample.ReadLatencyMs, sample.WriteLatencyMs)
	}
	if sample.QueueLength == nil || *sample.QueueLength != 3 {
		t.Fatalf("queue length wrong: %v", sample.QueueLength)
	}
	wantLatency := (10*2.0 + 5*4.0) / 15.0
	if sample.LatencyMs == nil || math.Abs(*sample.LatencyMs-wantLatency) > 0.0001 {
		t.Fatalf("weighted latency = %v, want %v", sample.LatencyMs, wantLatency)
	}
	if sample.Model == nil || len(*sample.Model) != 256 {
		t.Fatalf("model truncation wrong: %+v", sample.Model)
	}
	if got := aggregator.queueLengths["PhysicalDrive0"]; got != 3 {
		t.Fatalf("internal queue length = %v, want 3", got)
	}

	// Zero operation rates are valid metrics but produce nil combined latency.
	samples = aggregator.derive(2_200, []windowsDiskPDHMetrics{{
		device:           "PhysicalDrive0",
		readBytesPerSec:  floatPtr(500),
		writeBytesPerSec: floatPtr(1000),
		readOpsPerSec:    floatPtr(0),
		writeOpsPerSec:   floatPtr(0),
		utilizationPct:   floatPtr(0),
		readLatencyMs:    floatPtr(2),
		writeLatencyMs:   floatPtr(4),
	}}, nil)
	if len(samples) != 1 {
		t.Fatalf("samples = %+v", samples)
	}
	sample = samples[0]
	if sample.ReadBytes != 700 || sample.WriteBytes != 1400 || sample.ReadOps != 2 || sample.WriteOps != 1 {
		t.Fatalf("second cumulative integration wrong: %+v", sample)
	}
	if sample.UtilizationPct == nil || *sample.UtilizationPct != 0 {
		t.Fatalf("valid zero utilization = %v", sample.UtilizationPct)
	}
	if sample.LatencyMs != nil {
		t.Fatalf("zero ops latency must be nil, got %v", *sample.LatencyMs)
	}
	if sample.ReadIops == nil || *sample.ReadIops != 0 || sample.WriteIops == nil || *sample.WriteIops != 0 {
		t.Fatalf("zero ops rates should be valid zeros: read=%v write=%v", sample.ReadIops, sample.WriteIops)
	}
	if sample.ReadLatencyMs != nil || sample.WriteLatencyMs != nil || sample.QueueLength != nil {
		t.Fatalf("zero ops latency/absent queue must stay nil: readLat=%v writeLat=%v queue=%v",
			sample.ReadLatencyMs, sample.WriteLatencyMs, sample.QueueLength)
	}
	if _, exists := aggregator.queueLengths["PhysicalDrive0"]; exists {
		t.Fatal("missing queue counter should clear internal value")
	}

	// All counters invalid: device stays present (cumulative preserved) but no
	// sample with fabricated zero rates is emitted.
	samples = aggregator.derive(3_200, []windowsDiskPDHMetrics{{device: "PhysicalDrive0"}}, nil)
	if len(samples) != 0 {
		t.Fatalf("all-invalid counters produced samples: %+v", samples)
	}
	if got := aggregator.devices["PhysicalDrive0"].readBytes; got != 700 {
		t.Fatalf("invalid cycle lost cumulative baseline: %v", got)
	}

	// Next valid cycle integrates only its own interval (3.2s -> 4.2s).
	samples = aggregator.derive(4_200, []windowsDiskPDHMetrics{{
		device:          "PhysicalDrive0",
		readBytesPerSec: floatPtr(100),
	}}, nil)
	if len(samples) != 1 || samples[0].ReadBytes != 800 || samples[0].ReadBps == nil || *samples[0].ReadBps != 100 {
		t.Fatalf("recovered sample = %+v", samples)
	}

	// Vanished device is forgotten; reappearing starts a fresh cumulative
	// baseline instead of creating a spike.
	samples = aggregator.derive(5_200, []windowsDiskPDHMetrics{{
		device:          "PhysicalDrive1",
		readBytesPerSec: floatPtr(10),
		queueLength:     floatPtr(1),
	}}, nil)
	if len(samples) != 1 || samples[0].Device != "PhysicalDrive1" {
		t.Fatalf("vanished-cycle samples = %+v", samples)
	}
	if _, exists := aggregator.devices["PhysicalDrive0"]; exists {
		t.Fatal("vanished PhysicalDrive0 still tracked")
	}
	if len(aggregator.queueLengths) != 1 || aggregator.queueLengths["PhysicalDrive1"] != 1 {
		t.Fatalf("queue cleanup wrong: %+v", aggregator.queueLengths)
	}
	samples = aggregator.derive(6_200, []windowsDiskPDHMetrics{{
		device:          "PhysicalDrive0",
		readBytesPerSec: floatPtr(50),
	}}, nil)
	if len(samples) != 1 || samples[0].ReadBytes != 50 || samples[0].ReadOps != 0 {
		t.Fatalf("reappeared device baseline wrong: %+v", samples)
	}

	// Clock moved backwards: no cumulative integration, rates still reported.
	samples = aggregator.derive(5_000, []windowsDiskPDHMetrics{{
		device:          "PhysicalDrive0",
		readBytesPerSec: floatPtr(7),
	}}, nil)
	if len(samples) != 1 || samples[0].ReadBytes != 50 || samples[0].ReadBps == nil || *samples[0].ReadBps != 7 {
		t.Fatalf("backward clock sample = %+v", samples)
	}
	samples = aggregator.derive(6_000, []windowsDiskPDHMetrics{{
		device:          "PhysicalDrive0",
		readBytesPerSec: floatPtr(25),
	}}, nil)
	if len(samples) != 1 || samples[0].ReadBytes != 75 {
		t.Fatalf("post-backward sample = %+v", samples)
	}
}

func TestWindowsPDHAggregatorLatencyWeightingAndValidation(t *testing.T) {
	cases := []struct {
		name                      string
		readOps, writeOps         *float64
		readLatency, writeLatency *float64
		want                      *float64
	}{
		{name: "weighted", readOps: floatPtr(10), writeOps: floatPtr(30), readLatency: floatPtr(2), writeLatency: floatPtr(6), want: floatPtr(5)},
		{name: "zero ops side", readOps: floatPtr(10), writeOps: floatPtr(0), readLatency: floatPtr(2), writeLatency: floatPtr(100), want: floatPtr(2)},
		{name: "missing latency weighted by available", readOps: floatPtr(10), writeOps: floatPtr(5), readLatency: nil, writeLatency: floatPtr(4), want: floatPtr(4)},
		{name: "missing ops", readOps: nil, writeOps: nil, readLatency: floatPtr(2), writeLatency: floatPtr(4), want: nil},
		{name: "no operations", readOps: floatPtr(0), writeOps: floatPtr(0), readLatency: floatPtr(2), writeLatency: floatPtr(4), want: nil},
		{name: "negative ignored", readOps: floatPtr(-1), writeOps: floatPtr(5), readLatency: floatPtr(2), writeLatency: floatPtr(4), want: floatPtr(4)},
		{name: "nan ignored", readOps: floatPtr(5), writeOps: floatPtr(5), readLatency: floatPtr(math.NaN()), writeLatency: floatPtr(8), want: floatPtr(8)},
		{name: "inf ignored", readOps: floatPtr(5), writeOps: floatPtr(5), readLatency: floatPtr(math.Inf(1)), writeLatency: floatPtr(8), want: floatPtr(8)},
	}
	for _, testCase := range cases {
		got := combinedWindowsDiskLatencyMs(testCase.readOps, testCase.writeOps, testCase.readLatency, testCase.writeLatency)
		if testCase.want == nil {
			if got != nil {
				t.Errorf("%s: latency = %v, want nil", testCase.name, *got)
			}
			continue
		}
		if got == nil || math.Abs(*got-*testCase.want) > 0.0001 {
			t.Errorf("%s: latency = %v, want %v", testCase.name, got, *testCase.want)
		}
	}

	// Defensive validation in derive rejects NaN/negative/non-finite pointers
	// instead of emitting them on the wire.
	aggregator := &windowsPDHAggregator{}
	aggregator.resetBaseline(0)
	nan := math.NaN()
	negative := -5.0
	inf := math.Inf(1)
	samples := aggregator.derive(1_000, []windowsDiskPDHMetrics{{
		device:           "PhysicalDrive0",
		readBytesPerSec:  &nan,
		writeBytesPerSec: &negative,
		readOpsPerSec:    &inf,
		utilizationPct:   floatPtr(150),
		queueLength:      &negative,
	}}, nil)
	if len(samples) != 1 {
		t.Fatalf("expected utilization-only sample: %+v", samples)
	}
	sample := samples[0]
	if sample.ReadBps != nil || sample.WriteBps != nil || sample.UtilizationPct == nil || *sample.UtilizationPct != 100 {
		t.Fatalf("invalid rates leaked: %+v", sample)
	}
	if sample.ReadBytes != 0 || sample.WriteBytes != 0 || sample.ReadOps != 0 || sample.WriteOps != 0 {
		t.Fatalf("invalid rates must not integrate: %+v", sample)
	}
	if sample.LatencyMs != nil {
		t.Fatalf("latency should be nil: %+v", sample)
	}
	if _, exists := aggregator.queueLengths["PhysicalDrive0"]; exists {
		t.Fatal("negative queue length should be ignored")
	}

	allInvalid := aggregator.derive(2_000, []windowsDiskPDHMetrics{{
		device:           "PhysicalDrive0",
		readBytesPerSec:  &nan,
		writeBytesPerSec: &negative,
		queueLength:      &negative,
	}}, nil)
	if len(allInvalid) != 0 {
		t.Fatalf("all-invalid metrics emitted a sample: %+v", allInvalid)
	}
}

func TestWindowsPDHAggregatorAdvanceClockAndReset(t *testing.T) {
	aggregator := &windowsPDHAggregator{}
	aggregator.resetBaseline(1_000)
	aggregator.advanceClock(2_000)
	samples := aggregator.derive(3_000, []windowsDiskPDHMetrics{{
		device:          "PhysicalDrive0",
		readBytesPerSec: floatPtr(10),
	}}, nil)
	if len(samples) != 1 || samples[0].ReadBytes != 10 {
		t.Fatalf("advanceClock should bound integration to one interval: %+v", samples)
	}
	if aggregator.queueLengths == nil {
		t.Fatal("queue map not initialized")
	}
	aggregator.queueLengths["PhysicalDrive0"] = 2
	aggregator.reset()
	if aggregator.lastAt != 0 || aggregator.devices != nil || aggregator.queueLengths != nil {
		t.Fatalf("reset did not clear aggregator: %+v", aggregator)
	}
	// Reset loses the previous baseline: the next sample starts cumulative at
	// zero plus its own interval rather than continuing old counters.
	aggregator.resetBaseline(4_000)
	samples = aggregator.derive(5_000, []windowsDiskPDHMetrics{{
		device:          "PhysicalDrive0",
		readBytesPerSec: floatPtr(10),
	}}, nil)
	if len(samples) != 1 || samples[0].ReadBytes != 10 || samples[0].ReadOps != 0 {
		t.Fatalf("post-reset baseline wrong: %+v", samples)
	}
}

func TestWindowsPDHAggregatorBoundsAndModelHandling(t *testing.T) {
	aggregator := &windowsPDHAggregator{}
	aggregator.resetBaseline(0)
	metrics := make([]windowsDiskPDHMetrics, 0, 300)
	for index := 0; index < 300; index++ {
		metrics = append(metrics, windowsDiskPDHMetrics{
			device:           "PhysicalDrive" + strconv.Itoa(index),
			readBytesPerSec:  floatPtr(1),
			writeBytesPerSec: floatPtr(2),
		})
	}
	blank := "   "
	long := strings.Repeat("X", 400)
	samples := aggregator.derive(1_000, metrics, func(device string) *string {
		if device == "PhysicalDrive0" {
			return &blank
		}
		if device == "PhysicalDrive1" {
			return &long
		}
		return nil
	})
	if len(samples) != 256 {
		t.Fatalf("samples = %d, want 256", len(samples))
	}
	if len(aggregator.devices) != 300 {
		t.Fatalf("aggregator tracked %d devices, want 300", len(aggregator.devices))
	}
	if samples[0].Model != nil {
		t.Fatalf("blank model should become nil: %+v", samples[0].Model)
	}
	if samples[1].Model == nil || len(*samples[1].Model) != 256 {
		t.Fatalf("long model truncation wrong: %+v", samples[1].Model)
	}
	if samples[2].Model != nil {
		t.Fatalf("nil model should stay nil: %+v", samples[2].Model)
	}

	if got := windowsPDHFloatToInt64(math.NaN()); got != 0 {
		t.Fatalf("NaN int64 = %d", got)
	}
	if got := windowsPDHFloatToInt64(-10); got != 0 {
		t.Fatalf("negative int64 = %d", got)
	}
	if got := windowsPDHFloatToInt64(math.MaxFloat64); got != math.MaxInt64 {
		t.Fatalf("overflow int64 = %d", got)
	}
	if got := windowsPDHAddCounter(math.MaxInt64, 1e18); got < float64(math.MaxInt64) {
		t.Fatalf("overflow saturation = %v", got)
	}
}
