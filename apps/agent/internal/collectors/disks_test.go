package collectors

import (
	"encoding/binary"
	"math"
	"strconv"
	"strings"
	"testing"
)

func TestDeriveDiskSamplesRatesResetRolloverAndVanished(t *testing.T) {
	previous := make(map[string]diskCounters)
	now := int64(1_000_000)
	first := deriveDiskSamples(now, []diskReading{{
		device: "PhysicalDrive0", readBytes: 1000, writeBytes: 2000,
		readOps: 10, writeOps: 20, readTimeNs: 100_000_000, writeTimeNs: 200_000_000,
		ioTimeNs: 1_000_000_000, timeReliable: true,
	}}, previous)
	if len(first) != 1 || first[0].ReadBytes != 1000 || first[0].WriteBytes != 2000 {
		t.Fatalf("first sample = %+v", first)
	}
	if first[0].ReadBps != nil || first[0].WriteBps != nil || first[0].ReadIops != nil ||
		first[0].WriteIops != nil || first[0].UtilizationPct != nil || first[0].LatencyMs != nil ||
		first[0].ReadLatencyMs != nil || first[0].WriteLatencyMs != nil {
		t.Fatalf("first sample rates should be nil: %+v", first[0])
	}

	now += 2000
	queue := 3.0
	second := deriveDiskSamples(now, []diskReading{{
		device: "PhysicalDrive0", readBytes: 5000, writeBytes: 6000,
		readOps: 20, writeOps: 40, readTimeNs: 150_000_000, writeTimeNs: 400_000_000,
		ioTimeNs: 1_500_000_000, timeReliable: true, queueLength: &queue,
	}}, previous)
	sample := second[0]
	if sample.ReadBps == nil || math.Abs(*sample.ReadBps-2000) > 0.001 {
		t.Fatalf("read Bps = %v", sample.ReadBps)
	}
	if sample.WriteBps == nil || math.Abs(*sample.WriteBps-2000) > 0.001 {
		t.Fatalf("write Bps = %v", sample.WriteBps)
	}
	if sample.UtilizationPct == nil || math.Abs(*sample.UtilizationPct-25) > 0.001 {
		t.Fatalf("utilization = %v", sample.UtilizationPct)
	}
	if sample.LatencyMs == nil || math.Abs(*sample.LatencyMs-16.6666666667) > 0.001 {
		t.Fatalf("latency = %v", sample.LatencyMs)
	}
	if sample.ReadIops == nil || math.Abs(*sample.ReadIops-5) > 0.001 ||
		sample.WriteIops == nil || math.Abs(*sample.WriteIops-10) > 0.001 {
		t.Fatalf("iops = read %v write %v", sample.ReadIops, sample.WriteIops)
	}
	if sample.ReadLatencyMs == nil || math.Abs(*sample.ReadLatencyMs-5) > 0.001 ||
		sample.WriteLatencyMs == nil || math.Abs(*sample.WriteLatencyMs-10) > 0.001 {
		t.Fatalf("split latency = read %v write %v", sample.ReadLatencyMs, sample.WriteLatencyMs)
	}
	if sample.QueueLength == nil || *sample.QueueLength != 3 {
		t.Fatalf("queue length = %v", sample.QueueLength)
	}

	// Counter reset: lower counters start a new baseline with nil rates instead
	// of overflowing into a spike.
	now += 2000
	reset := deriveDiskSamples(now, []diskReading{{
		device: "PhysicalDrive0", readBytes: 100, writeBytes: 200,
		readOps: 1, writeOps: 2, readTimeNs: 5_000_000, writeTimeNs: 5_000_000,
		ioTimeNs: 10_000_000, timeReliable: true,
	}}, previous)
	sample = reset[0]
	if sample.ReadBps != nil || sample.WriteBps != nil || sample.ReadIops != nil ||
		sample.WriteIops != nil || sample.UtilizationPct != nil || sample.LatencyMs != nil ||
		sample.ReadLatencyMs != nil || sample.WriteLatencyMs != nil || sample.QueueLength != nil {
		t.Fatalf("reset sample should have nil rates: %+v", sample)
	}
	if sample.ReadBytes != 100 || sample.WriteBytes != 200 || sample.ReadOps != 1 || sample.WriteOps != 2 {
		t.Fatalf("reset cumulative counters = %+v", sample)
	}

	now += 2000
	afterReset := deriveDiskSamples(now, []diskReading{{
		device: "PhysicalDrive0", readBytes: 300, writeBytes: 400,
		readOps: 3, writeOps: 4, readTimeNs: 25_000_000, writeTimeNs: 35_000_000,
		ioTimeNs: 20_000_000, timeReliable: true,
	}}, previous)
	sample = afterReset[0]
	if sample.ReadBps == nil || math.Abs(*sample.ReadBps-100) > 0.001 {
		t.Fatalf("post-reset read Bps = %v", sample.ReadBps)
	}
	if sample.WriteBps == nil || math.Abs(*sample.WriteBps-100) > 0.001 {
		t.Fatalf("post-reset write Bps = %v", sample.WriteBps)
	}
	if sample.UtilizationPct == nil || math.Abs(*sample.UtilizationPct-0.5) > 0.001 {
		t.Fatalf("post-reset utilization = %v", sample.UtilizationPct)
	}
	if sample.LatencyMs == nil || math.Abs(*sample.LatencyMs-2.5) > 0.001 {
		t.Fatalf("post-reset latency = %v", sample.LatencyMs)
	}
	if sample.ReadLatencyMs == nil || math.Abs(*sample.ReadLatencyMs-10) > 0.001 ||
		sample.WriteLatencyMs == nil || math.Abs(*sample.WriteLatencyMs-15) > 0.001 {
		t.Fatalf("post-reset split latency = read %v write %v", sample.ReadLatencyMs, sample.WriteLatencyMs)
	}

	// Vanished device is forgotten; reappearing with high counters starts a
	// fresh baseline instead of producing a huge delta.
	now += 2000
	vanished := deriveDiskSamples(now, []diskReading{{
		device: "PhysicalDrive1", readBytes: 10, writeBytes: 20,
		readOps: 1, writeOps: 1, ioTimeNs: 1, timeReliable: true,
	}}, previous)
	if len(vanished) != 1 || len(previous) != 1 {
		t.Fatalf("vanished cleanup failed: samples=%+v previous=%+v", vanished, previous)
	}
	if _, exists := previous["PhysicalDrive0"]; exists {
		t.Fatal("vanished PhysicalDrive0 still tracked")
	}
	now += 2000
	reappeared := deriveDiskSamples(now, []diskReading{
		{device: "PhysicalDrive0", readBytes: 999999999, writeBytes: 999999999, readOps: 1000, writeOps: 1000, ioTimeNs: 1_000_000_000, timeReliable: true},
		{device: "PhysicalDrive1", readBytes: 10, writeBytes: 20, readOps: 1, writeOps: 1, ioTimeNs: 1, timeReliable: true},
	}, previous)
	if reappeared[0].ReadBps != nil || reappeared[0].WriteBps != nil || reappeared[0].UtilizationPct != nil {
		t.Fatalf("reappeared device should start fresh baseline: %+v", reappeared[0])
	}
}

func TestDeriveDiskSamplesUnreliableTimingStaysNil(t *testing.T) {
	previous := make(map[string]diskCounters)
	now := int64(10_000)
	deriveDiskSamples(now, []diskReading{{
		device: "PhysicalDrive2", readBytes: 100, writeBytes: 100,
		readOps: 5, writeOps: 5, ioTimeNs: 0, timeReliable: false,
	}}, previous)
	now += 2000
	samples := deriveDiskSamples(now, []diskReading{{
		device: "PhysicalDrive2", readBytes: 500, writeBytes: 700,
		readOps: 10, writeOps: 10, ioTimeNs: 0, timeReliable: false,
	}}, previous)
	sample := samples[0]
	if sample.ReadBps == nil || math.Abs(*sample.ReadBps-200) > 0.001 {
		t.Fatalf("read Bps = %v", sample.ReadBps)
	}
	if sample.WriteBps == nil || math.Abs(*sample.WriteBps-300) > 0.001 {
		t.Fatalf("write Bps = %v", sample.WriteBps)
	}
	if sample.UtilizationPct != nil || sample.LatencyMs != nil {
		t.Fatalf("unreliable timing must stay nil: util=%v latency=%v", sample.UtilizationPct, sample.LatencyMs)
	}
	// Timing becomes available: baseline switches over with nil timing one
	// interval, then normal computation.
	now += 2000
	reliable := deriveDiskSamples(now, []diskReading{{
		device: "PhysicalDrive2", readBytes: 900, writeBytes: 1100,
		readOps: 20, writeOps: 20, ioTimeNs: 100_000_000, timeReliable: true,
	}}, previous)
	if reliable[0].UtilizationPct != nil || reliable[0].LatencyMs != nil {
		t.Fatalf("timing reliability switch should reset timing baseline: %+v", reliable[0])
	}
	now += 2000
	normal := deriveDiskSamples(now, []diskReading{{
		device: "PhysicalDrive2", readBytes: 1300, writeBytes: 1500,
		readOps: 30, writeOps: 30, ioTimeNs: 500_000_000, timeReliable: true,
	}}, previous)
	if normal[0].UtilizationPct == nil || math.Abs(*normal[0].UtilizationPct-20) > 0.001 {
		t.Fatalf("utilization = %v", normal[0].UtilizationPct)
	}
	if normal[0].LatencyMs == nil || math.Abs(*normal[0].LatencyMs-20) > 0.001 {
		t.Fatalf("latency = %v", normal[0].LatencyMs)
	}
}

func TestDeriveDiskSamplesValidationOrderingAndBounds(t *testing.T) {
	previous := make(map[string]diskCounters)
	model := "  " + strings.Repeat("M", 300) + "  "
	readings := []diskReading{
		{device: "", readBytes: 1},
		{device: "bad", readBytes: -1},
		{device: "PhysicalDrive1", readBytes: 10, model: &model},
		{device: "PhysicalDrive1", readBytes: 999},
		{device: "PhysicalDrive0", readBytes: 5, model: blankModelPtr()},
	}
	samples := deriveDiskSamples(1000, readings, previous)
	if len(samples) != 2 {
		t.Fatalf("samples = %+v", samples)
	}
	if samples[0].Device != "PhysicalDrive1" || samples[0].ReadBytes != 10 {
		t.Fatalf("ordering/dedup wrong: %+v", samples)
	}
	if samples[0].Model == nil || len(*samples[0].Model) != 256 {
		t.Fatalf("model truncation wrong: %+v", samples[0].Model)
	}
	if samples[1].Model != nil {
		t.Fatalf("blank model should be nil: %+v", samples[1].Model)
	}

	many := make([]diskReading, 0, 300)
	for index := 0; index < 300; index++ {
		many = append(many, diskReading{device: "Disk" + strconv.Itoa(index), readBytes: 1})
	}
	bounded := deriveDiskSamples(1000, many, make(map[string]diskCounters))
	if len(bounded) != 256 {
		t.Fatalf("bounded samples = %d, want 256", len(bounded))
	}
}

func blankModelPtr() *string {
	value := "   "
	return &value
}

func buildDiskPerformanceBuffer(readBytes, writeBytes, readTime, writeTime int64, readOps, writeOps uint32) []byte {
	buffer := make([]byte, 88)
	little := binary.LittleEndian
	little.PutUint64(buffer[0:8], uint64(readBytes))
	little.PutUint64(buffer[8:16], uint64(writeBytes))
	little.PutUint64(buffer[16:24], uint64(readTime))
	little.PutUint64(buffer[24:32], uint64(writeTime))
	little.PutUint64(buffer[32:40], 12345)
	little.PutUint32(buffer[40:44], readOps)
	little.PutUint32(buffer[44:48], writeOps)
	little.PutUint32(buffer[48:52], 7)
	little.PutUint64(buffer[56:64], 999)
	little.PutUint32(buffer[64:68], 3)
	return buffer
}

func TestParseDiskPerformance(t *testing.T) {
	buffer := buildDiskPerformanceBuffer(3_000_000_000_000, 2_000_000_000_000, 123_456, 23_456, 0xFFFFFFFF, 77)
	parsed, ok := parseDiskPerformanceCounters(buffer)
	if !ok {
		t.Fatal("parseDiskPerformanceCounters failed")
	}
	if parsed.readBytes != 3_000_000_000_000 || parsed.writeBytes != 2_000_000_000_000 {
		t.Fatalf("bytes = %+v", parsed)
	}
	if parsed.readOps != 4294967295 || parsed.writeOps != 77 {
		t.Fatalf("ops = %+v", parsed)
	}
	if !parsed.timeReliable || parsed.ioTimeNs != (123_456+23_456)*100 ||
		parsed.readTimeNs != 123_456*100 || parsed.writeTimeNs != 23_456*100 {
		t.Fatalf("timing = %+v", parsed)
	}
	if parsed.queueLength == nil || *parsed.queueLength != 7 {
		t.Fatalf("queue length = %v", parsed.queueLength)
	}

	zeroTimingWithOps := buildDiskPerformanceBuffer(1000, 2000, 0, 0, 5, 5)
	parsed, ok = parseDiskPerformanceCounters(zeroTimingWithOps)
	if !ok {
		t.Fatal("zero timing buffer should parse")
	}
	if parsed.timeReliable || parsed.ioTimeNs != 0 {
		t.Fatalf("zero timing with I/O must be unreliable: %+v", parsed)
	}
	idle := buildDiskPerformanceBuffer(0, 0, 0, 0, 0, 0)
	parsed, ok = parseDiskPerformanceCounters(idle)
	if !ok || !parsed.timeReliable {
		t.Fatalf("idle zero timing should be reliable: %+v ok=%v", parsed, ok)
	}
	if _, ok := parseDiskPerformanceCounters(buffer[:47]); ok {
		t.Fatal("short performance buffer must be rejected")
	}
	negative := buildDiskPerformanceBuffer(-1, 0, 0, 0, 0, 0)
	if _, ok := parseDiskPerformanceCounters(negative); ok {
		t.Fatal("negative counters must be rejected")
	}
}

func TestParseStorageDeviceDescriptor(t *testing.T) {
	build := func(vendor, product string) []byte {
		buffer := make([]byte, 128)
		binary.LittleEndian.PutUint32(buffer[0:4], 1)
		binary.LittleEndian.PutUint32(buffer[4:8], uint32(len(buffer)))
		binary.LittleEndian.PutUint32(buffer[12:16], 36)
		vendorBytes := append([]byte(vendor), 0)
		copy(buffer[36:], vendorBytes)
		productOffset := 36 + len(vendorBytes)
		binary.LittleEndian.PutUint32(buffer[16:20], uint32(productOffset))
		copy(buffer[productOffset:], append([]byte(product), 0))
		return buffer
	}
	if got := parseDiskStorageDescriptor(build("NVMe", "Test Disk")); got != "NVMe Test Disk" {
		t.Fatalf("model = %q", got)
	}
	if got := parseDiskStorageDescriptor(build("ACME", "ACME Drive   Gen1")); got != "ACME Drive Gen1" {
		t.Fatalf("dedup vendor model = %q", got)
	}
	if got := parseDiskStorageDescriptor(build("Ven\x01dor", "Pro\nduct")); got != "Ven dor Pro duct" {
		t.Fatalf("sanitized model = %q", got)
	}
	if got := parseDiskStorageDescriptor(build("", "")); got != "" {
		t.Fatalf("empty model = %q", got)
	}
	if got := parseDiskStorageDescriptor(make([]byte, 20)); got != "" {
		t.Fatalf("short descriptor = %q", got)
	}
	long := build("Vendor", strings.Repeat("X", 400))
	if got := parseDiskStorageDescriptor(long); len(got) == 0 || len(got) > 256 {
		t.Fatalf("long model len = %d", len(got))
	}
}
