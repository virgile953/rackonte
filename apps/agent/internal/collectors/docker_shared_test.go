package collectors

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

func TestDockerHelpers(t *testing.T) {
	if health := healthFromStatus("Up 2 hours (healthy)"); health == nil || *health != "healthy" {
		t.Fatalf("healthy = %+v", health)
	}
	if health := healthFromStatus("Up 2 hours (unhealthy)"); health == nil || *health != "unhealthy" {
		t.Fatalf("unhealthy = %+v", health)
	}
	if health := healthFromStatus("Up 2 hours"); health != nil {
		t.Fatalf("health should be null: %+v", health)
	}
	if round2(12.3456) != 12.35 {
		t.Fatalf("round2 = %v", round2(12.3456))
	}
}

func TestNormalizeDockerPipeEndpoint(t *testing.T) {
	valid := map[string]string{
		`\\.\pipe\docker_engine`:         `\\.\pipe\docker_engine`,
		`\\.\PIPE\docker_engine`:         `\\.\pipe\docker_engine`,
		`//./pipe/docker_engine`:         `\\.\pipe\docker_engine`,
		"npipe:////./pipe/docker_engine": `\\.\pipe\docker_engine`,
		"npipe://./pipe/docker_engine":   `\\.\pipe\docker_engine`,
		"NPIPE:////./pipe/rackonte_test": `\\.\pipe\rackonte_test`,
	}
	for input, expected := range valid {
		actual, ok := normalizeDockerPipeEndpoint(input)
		if !ok || actual != expected {
			t.Fatalf("normalize(%q) = %q, %v; want %q", input, actual, ok, expected)
		}
	}
	invalid := []string{
		"",
		"unix:///var/run/docker.sock",
		"tcp://127.0.0.1:2375",
		`C:\\.\pipe\docker_engine`,
		`\\.\pipe\`,
		`\\.\pipe\a\b`,
		"npipe:////./pipe/",
		"npipe://",
	}
	for _, input := range invalid {
		if value, ok := normalizeDockerPipeEndpoint(input); ok {
			t.Fatalf("normalize(%q) unexpectedly succeeded: %q", input, value)
		}
	}
}

func TestDockerSocketUnavailablePortable(t *testing.T) {
	set := &Set{DockerSocket: filepath.Join(t.TempDir(), "missing.sock")}
	if set.DockerAvailable() {
		t.Fatal("missing Docker endpoint reported available")
	}
	statusErr := set.DockerSocketStatus()
	if statusErr == nil {
		t.Fatal("expected DockerSocketStatus error")
	}
	if reason, ok := UnavailableReason(statusErr); !ok || reason != "missing-dependency" {
		t.Fatalf("status reason = %q ok=%v err=%v", reason, ok, statusErr)
	}
	if _, err := set.Containers(context.Background()); err == nil {
		t.Fatal("expected an unavailable Docker endpoint error")
	} else if reason, ok := UnavailableReason(err); !ok || reason != "missing-dependency" {
		t.Fatalf("containers reason = %q ok=%v err=%v", reason, ok, err)
	}
	empty := &Set{}
	if empty.DockerAvailable() || empty.DockerSocketStatus() == nil {
		t.Fatal("empty Docker endpoint reported available")
	}
}

func fakeDockerTransport(list []dockerContainer, stats map[string]dockerStats) func(context.Context, time.Duration, string, any) error {
	return func(_ context.Context, _ time.Duration, path string, target any) error {
		switch {
		case path == "/containers/json?all=1":
			pointer, ok := target.(*[]dockerContainer)
			if !ok {
				return errors.New("unexpected list target")
			}
			*pointer = append([]dockerContainer(nil), list...)
			return nil
		case strings.HasPrefix(path, "/containers/") && strings.HasSuffix(path, "/stats?stream=false"):
			id := strings.TrimSuffix(strings.TrimPrefix(path, "/containers/"), "/stats?stream=false")
			value, ok := stats[id]
			if !ok {
				return errors.New("container stats missing")
			}
			pointer, ok := target.(*dockerStats)
			if !ok {
				return errors.New("unexpected stats target")
			}
			*pointer = value
			return nil
		default:
			return errors.New("unexpected Docker path " + path)
		}
	}
}

func dockerCPUFixture(total, system, online uint64) *dockerCPUStats {
	stats := &dockerCPUStats{SystemCPUUsage: system, OnlineCPUs: online}
	stats.CPUUsage.TotalUsage = total
	return stats
}

func TestCollectDockerContainersSharedLogicAndWindowsMemoryFallback(t *testing.T) {
	list := []dockerContainer{
		{ID: "container1", Names: []string{"/web"}, Image: "nginx:latest", State: "running", Status: "Up 1 minute (healthy)", Created: 1700000000},
		{ID: "container2", Names: []string{"/win"}, Image: "mcr.microsoft.com/windows/servercore", State: "running", Status: "Up 2 minutes"},
		{ID: "container3", Names: []string{"/idle"}, Image: "busybox", State: "exited", Status: "Exited (0)"},
	}
	firstStats := map[string]dockerStats{
		"container1": {
			CPUStats:    dockerCPUFixture(200, 2000, 2),
			PreCPUStats: dockerCPUFixture(100, 1000, 1),
			MemoryStats: &dockerMemoryStats{Usage: 1000, Limit: 4096, Stats: map[string]uint64{"inactive_file": 100}},
			Networks:    map[string]dockerNetworkStats{"eth0": {RxBytes: 500, TxBytes: 600}},
			BlkioStats:  &dockerBlkioStats{IOServiceBytesRecursive: []dockerBlkioEntry{{Op: "Read", Value: 1000}, {Op: "Write", Value: 2000}}},
		},
		"container2": {
			OSType:      "windows",
			NumProcs:    4,
			MemoryStats: &dockerMemoryStats{Commit: 1000, PrivateWorkingSet: 700},
		},
	}
	request := fakeDockerTransport(list, firstStats)
	collector := &dockerCollector{}
	containers, err := collectDockerContainers(context.Background(), func() error { return nil }, request, collector)
	if err != nil {
		t.Fatal(err)
	}
	if len(containers) != 3 {
		t.Fatalf("containers = %+v", containers)
	}
	web := containers[0]
	if web.Name != "web" || web.Health == nil || *web.Health != "healthy" || web.CPUPct == nil || *web.CPUPct != 20 {
		t.Fatalf("web = %+v", web)
	}
	if web.MemoryBytes == nil || *web.MemoryBytes != 900 || web.MemoryLimitBytes == nil || *web.MemoryLimitBytes != 4096 {
		t.Fatalf("web memory = %+v / %+v", web.MemoryBytes, web.MemoryLimitBytes)
	}
	if web.NetworkRxBytes == nil || *web.NetworkRxBytes != 500 || web.NetworkTxBytes == nil || *web.NetworkTxBytes != 600 {
		t.Fatalf("web network = %+v / %+v", web.NetworkRxBytes, web.NetworkTxBytes)
	}
	if web.BlockReadBytes == nil || *web.BlockReadBytes != 1000 || web.BlockWriteBytes == nil || *web.BlockWriteBytes != 2000 {
		t.Fatalf("web block = %+v / %+v", web.BlockReadBytes, web.BlockWriteBytes)
	}
	win := containers[1]
	if win.MemoryBytes == nil || *win.MemoryBytes != 700 {
		t.Fatalf("windows memory fallback = %+v", win.MemoryBytes)
	}
	if win.MemoryLimitBytes != nil {
		t.Fatalf("windows memory limit must stay null, got %+v", *win.MemoryLimitBytes)
	}
	if win.CPUPct != nil || containers[2].State != "exited" || containers[2].CPUPct != nil {
		t.Fatalf("unexpected CPU/state = %+v / %+v", win, containers[2])
	}

	// Second call exercises the cached CPU pair when precpu/cpu system deltas
	// are zero and the Windows container's cache field is absent.
	list = list[:2]
	secondStats := map[string]dockerStats{
		"container1": {
			CPUStats:    dockerCPUFixture(250, 3000, 2),
			PreCPUStats: dockerCPUFixture(200, 3000, 1),
			MemoryStats: &dockerMemoryStats{Usage: 500, Limit: 4096, Stats: map[string]uint64{"cache": 100}},
		},
		"container2": {
			OSType:      "windows",
			NumProcs:    4,
			MemoryStats: &dockerMemoryStats{Commit: 700, PrivateWorkingSet: 500},
		},
	}
	request = fakeDockerTransport(list, secondStats)
	second, err := collectDockerContainers(context.Background(), func() error { return nil }, request, collector)
	if err != nil {
		t.Fatal(err)
	}
	if second[0].CPUPct == nil || *second[0].CPUPct != 10 {
		t.Fatalf("cached CPU = %+v, want 10", second[0].CPUPct)
	}
	if second[0].MemoryBytes == nil || *second[0].MemoryBytes != 400 || second[1].MemoryBytes == nil || *second[1].MemoryBytes != 500 {
		t.Fatalf("memory fallback = %+v / %+v", second[0].MemoryBytes, second[1].MemoryBytes)
	}
	if second[1].MemoryLimitBytes != nil {
		t.Fatalf("windows memory limit must stay null, got %+v", *second[1].MemoryLimitBytes)
	}
}

func TestCollectDockerContainersWindowsStatsJSON(t *testing.T) {
	list := []dockerContainer{{ID: "wincontainer1", Names: []string{"/win"}, State: "running"}}
	var stats dockerStats
	if err := json.Unmarshal([]byte(`{
		"read":"2024-01-01T00:00:01Z",
		"preread":"2024-01-01T00:00:00Z",
		"os_type":"windows",
		"num_procs":4,
		"cpu_stats":{"cpu_usage":{"total_usage":5000000}},
		"precpu_stats":{"cpu_usage":{"total_usage":1000000}},
		"memory_stats":{"commitbytes":1000,"commitpeakbytes":1500,"privateworkingset":700},
		"networks":{"nat":{"rx_bytes":30,"tx_bytes":40}},
		"storage_stats":{"read_size_bytes":1234,"write_size_bytes":5678}
	}`), &stats); err != nil {
		t.Fatal(err)
	}
	request := fakeDockerTransport(list, map[string]dockerStats{"wincontainer1": stats})
	containers, err := collectDockerContainers(context.Background(), func() error { return nil }, request, &dockerCollector{})
	if err != nil {
		t.Fatal(err)
	}
	if len(containers) != 1 {
		t.Fatalf("containers = %+v", containers)
	}
	win := containers[0]
	if win.CPUPct == nil || *win.CPUPct != 10 {
		t.Fatalf("windows cpu = %+v, want 10", win.CPUPct)
	}
	if win.MemoryBytes == nil || *win.MemoryBytes != 700 {
		t.Fatalf("windows memory = %+v, want 700", win.MemoryBytes)
	}
	if win.MemoryLimitBytes != nil {
		t.Fatalf("windows memory limit = %+v, want nil", win.MemoryLimitBytes)
	}
	if win.BlockReadBytes == nil || *win.BlockReadBytes != 1234 || win.BlockWriteBytes == nil || *win.BlockWriteBytes != 5678 {
		t.Fatalf("windows block io = %+v / %+v", win.BlockReadBytes, win.BlockWriteBytes)
	}
	if win.NetworkRxBytes == nil || *win.NetworkRxBytes != 30 || win.NetworkTxBytes == nil || *win.NetworkTxBytes != 40 {
		t.Fatalf("windows network = %+v / %+v", win.NetworkRxBytes, win.NetworkTxBytes)
	}

	// Commit-only Windows responses fall back to commitbytes; responses with
	// no usable memory counters must stay null rather than report zero.
	commitOnly := stats
	commitOnly.MemoryStats = &dockerMemoryStats{Commit: 900}
	request = fakeDockerTransport(list, map[string]dockerStats{"wincontainer1": commitOnly})
	containers, err = collectDockerContainers(context.Background(), func() error { return nil }, request, &dockerCollector{})
	if err != nil {
		t.Fatal(err)
	}
	if containers[0].MemoryBytes == nil || *containers[0].MemoryBytes != 900 || containers[0].MemoryLimitBytes != nil {
		t.Fatalf("commit fallback = %+v / %+v", containers[0].MemoryBytes, containers[0].MemoryLimitBytes)
	}
	missing := stats
	missing.MemoryStats = &dockerMemoryStats{}
	missing.StorageStats = nil
	request = fakeDockerTransport(list, map[string]dockerStats{"wincontainer1": missing})
	containers, err = collectDockerContainers(context.Background(), func() error { return nil }, request, &dockerCollector{})
	if err != nil {
		t.Fatal(err)
	}
	if containers[0].MemoryBytes != nil || containers[0].MemoryLimitBytes != nil {
		t.Fatalf("absent windows memory must stay null: %+v / %+v", containers[0].MemoryBytes, containers[0].MemoryLimitBytes)
	}
	if containers[0].BlockReadBytes != nil || containers[0].BlockWriteBytes != nil {
		t.Fatalf("absent storage stats must stay null: %+v / %+v", containers[0].BlockReadBytes, containers[0].BlockWriteBytes)
	}
}

func TestCollectDockerContainersWindowsStorageStatsPresence(t *testing.T) {
	list := []dockerContainer{{ID: "wincontainer", Names: []string{"/win"}, State: "running"}}
	cases := []struct {
		name         string
		storageField string
		wantRead     *int64
		wantWrite    *int64
	}{
		{name: "absent storage_stats"},
		{name: "empty object", storageField: `"storage_stats":{}`},
		{name: "null object", storageField: `"storage_stats":null`},
		{name: "null fields", storageField: `"storage_stats":{"read_size_bytes":null,"write_size_bytes":null}`},
		{name: "partial read only", storageField: `"storage_stats":{"read_size_bytes":77}`, wantRead: shared.Ptr(int64(77))},
		{name: "partial write only", storageField: `"storage_stats":{"write_size_bytes":88}`, wantWrite: shared.Ptr(int64(88))},
		{name: "explicit zeros", storageField: `"storage_stats":{"read_size_bytes":0,"write_size_bytes":0}`, wantRead: shared.Ptr(int64(0)), wantWrite: shared.Ptr(int64(0))},
		{name: "explicit zero and value", storageField: `"storage_stats":{"read_size_bytes":0,"write_size_bytes":123}`, wantRead: shared.Ptr(int64(0)), wantWrite: shared.Ptr(int64(123))},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			payload := `{"os_type":"windows","num_procs":4,"memory_stats":{"commitbytes":1000}`
			if tc.storageField != "" {
				payload += "," + tc.storageField
			}
			payload += "}"
			var stats dockerStats
			if err := json.Unmarshal([]byte(payload), &stats); err != nil {
				t.Fatal(err)
			}
			request := fakeDockerTransport(list, map[string]dockerStats{"wincontainer": stats})
			containers, err := collectDockerContainers(context.Background(), func() error { return nil }, request, &dockerCollector{})
			if err != nil {
				t.Fatal(err)
			}
			if len(containers) != 1 {
				t.Fatalf("containers = %+v", containers)
			}
			win := containers[0]
			check := func(label string, got, want *int64) {
				t.Helper()
				if want == nil {
					if got != nil {
						t.Fatalf("%s = %d, want nil", label, *got)
					}
					return
				}
				if got == nil || *got != *want {
					t.Fatalf("%s = %v, want %d", label, got, *want)
				}
			}
			check("block read bytes", win.BlockReadBytes, tc.wantRead)
			check("block write bytes", win.BlockWriteBytes, tc.wantWrite)
		})
	}
}

func TestCollectDockerContainersLinuxStatsWithEmptyStorageObject(t *testing.T) {
	// Docker's API types can serialize an empty storage_stats object on Linux;
	// it must not switch Linux stats over to the Windows schema.
	list := []dockerContainer{{ID: "linuxcontainer1", Names: []string{"/linux"}, State: "running"}}
	var stats dockerStats
	if err := json.Unmarshal([]byte(`{
		"read":"2024-01-01T00:00:01Z",
		"preread":"2024-01-01T00:00:00Z",
		"os_type":"linux",
		"cpu_stats":{"cpu_usage":{"total_usage":200},"system_cpu_usage":2000,"online_cpus":2},
		"precpu_stats":{"cpu_usage":{"total_usage":100},"system_cpu_usage":1000},
		"memory_stats":{"usage":1000,"limit":4096,"stats":{"inactive_file":100}},
		"storage_stats":{},
		"blkio_stats":{"io_service_bytes_recursive":[{"op":"Read","value":10},{"op":"Write","value":20}]}
	}`), &stats); err != nil {
		t.Fatal(err)
	}
	if dockerStatsIsWindows(&stats) {
		t.Fatal("Linux stats with empty storage_stats misclassified as Windows")
	}
	request := fakeDockerTransport(list, map[string]dockerStats{"linuxcontainer1": stats})
	containers, err := collectDockerContainers(context.Background(), func() error { return nil }, request, &dockerCollector{})
	if err != nil {
		t.Fatal(err)
	}
	linux := containers[0]
	if linux.CPUPct == nil || *linux.CPUPct != 20 {
		t.Fatalf("linux cpu = %+v, want 20", linux.CPUPct)
	}
	if linux.MemoryBytes == nil || *linux.MemoryBytes != 900 || linux.MemoryLimitBytes == nil || *linux.MemoryLimitBytes != 4096 {
		t.Fatalf("linux memory = %+v / %+v", linux.MemoryBytes, linux.MemoryLimitBytes)
	}
	if linux.BlockReadBytes == nil || *linux.BlockReadBytes != 10 || linux.BlockWriteBytes == nil || *linux.BlockWriteBytes != 20 {
		t.Fatalf("linux block io = %+v / %+v", linux.BlockReadBytes, linux.BlockWriteBytes)
	}
}

func TestCollectDockerContainersBoundsConcurrencyAndCount(t *testing.T) {
	list := make([]dockerContainer, 0, 520)
	for index := 0; index < 520; index++ {
		state := "exited"
		if index < 12 {
			state = "running"
		}
		list = append(list, dockerContainer{ID: shared.NewUUID(), State: state})
	}
	var active, peak, statsCalls atomic.Int64
	request := func(ctx context.Context, timeout time.Duration, path string, target any) error {
		if path == "/containers/json?all=1" {
			pointer := target.(*[]dockerContainer)
			*pointer = append([]dockerContainer(nil), list...)
			return nil
		}
		current := active.Add(1)
		for {
			old := peak.Load()
			if current <= old || peak.CompareAndSwap(old, current) {
				break
			}
		}
		time.Sleep(2 * time.Millisecond)
		active.Add(-1)
		statsCalls.Add(1)
		return errors.New("stats unavailable")
	}
	containers, err := collectDockerContainers(context.Background(), func() error { return nil }, request, &dockerCollector{})
	if err != nil {
		t.Fatal(err)
	}
	if len(containers) != dockerMaxContainers {
		t.Fatalf("len = %d, want %d", len(containers), dockerMaxContainers)
	}
	if statsCalls.Load() != 12 {
		t.Fatalf("stats calls = %d, want 12", statsCalls.Load())
	}
	if peak.Load() > dockerStatsConcurrency {
		t.Fatalf("peak stats concurrency = %d, want <= %d", peak.Load(), dockerStatsConcurrency)
	}
}

func TestCollectDockerContainersHonorsStatusError(t *testing.T) {
	called := false
	_, err := collectDockerContainers(context.Background(), func() error {
		return DependencyMissing("docker missing", ErrDockerUnavailable)
	}, func(context.Context, time.Duration, string, any) error {
		called = true
		return nil
	}, &dockerCollector{})
	if err == nil || called {
		t.Fatalf("err=%v called=%v", err, called)
	}
	if reason, ok := UnavailableReason(err); !ok || reason != "missing-dependency" {
		t.Fatalf("reason = %q ok=%v", reason, ok)
	}
}

func TestDockerStructsJSONFixtureShape(t *testing.T) {
	var stats dockerStats
	if err := json.Unmarshal([]byte(`{"os_type":"windows","num_procs":4,"memory_stats":{"usage":10,"limit":20,"stats":{"inactive_file":3},"commitbytes":100,"commitpeakbytes":120,"privateworkingset":70},"storage_stats":{"read_size_bytes":1,"write_size_bytes":2}}`), &stats); err != nil {
		t.Fatal(err)
	}
	if stats.OSType != "windows" || stats.NumProcs != 4 || stats.MemoryStats == nil || stats.MemoryStats.Stats["inactive_file"] != 3 {
		t.Fatalf("stats = %+v", stats)
	}
	if stats.MemoryStats.Commit != 100 || stats.MemoryStats.CommitPeak != 120 || stats.MemoryStats.PrivateWorkingSet != 70 {
		t.Fatalf("windows memory stats = %+v", stats.MemoryStats)
	}
	if stats.StorageStats == nil || stats.StorageStats.ReadSizeBytes == nil || *stats.StorageStats.ReadSizeBytes != 1 ||
		stats.StorageStats.WriteSizeBytes == nil || *stats.StorageStats.WriteSizeBytes != 2 {
		t.Fatalf("storage stats = %+v", stats.StorageStats)
	}
}
