package collectors

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

const (
	dockerAPIVersion         = "v1.44"
	dockerMaxContainers      = 512
	dockerStatsConcurrency   = 4
	dockerListTimeout        = 5 * time.Second
	dockerStatsTimeout       = 3 * time.Second
	dockerMaxResponseBytes   = 8_000_000
	defaultWindowsDockerPipe = `\\.\pipe\docker_engine`
)

// Exported sentinel errors let the runtime and tests distinguish missing or
// inaccessible Docker endpoints from transient API failures. Platform status
// helpers wrap them in collectors.UnavailableError constructors.
var (
	ErrDockerUnavailable  = errors.New("Docker is unavailable")
	ErrDockerAccessDenied = errors.New("Docker access denied")
)

type dockerCPUPair struct {
	cpu    uint64
	system uint64
}

type dockerContainer struct {
	ID      string            `json:"Id"`
	Names   []string          `json:"Names"`
	Image   string            `json:"Image"`
	State   string            `json:"State"`
	Status  string            `json:"Status"`
	Created int64             `json:"Created"`
	Labels  map[string]string `json:"Labels"`
}

type dockerCPUStats struct {
	CPUUsage struct {
		TotalUsage uint64 `json:"total_usage"`
	} `json:"cpu_usage"`
	SystemCPUUsage uint64 `json:"system_cpu_usage"`
	OnlineCPUs     uint64 `json:"online_cpus"`
}

type dockerMemoryStats struct {
	Usage             uint64            `json:"usage"`
	Limit             uint64            `json:"limit"`
	Stats             map[string]uint64 `json:"stats"`
	Commit            uint64            `json:"commitbytes"`
	CommitPeak        uint64            `json:"commitpeakbytes"`
	PrivateWorkingSet uint64            `json:"privateworkingset"`
}

type dockerStorageStats struct {
	// Docker omits zero/absent counters, so storage_stats can be an empty
	// object even when the fields are absent. Pointers preserve the difference
	// between an omitted/null counter and an explicitly reported zero.
	ReadSizeBytes  *uint64 `json:"read_size_bytes"`
	WriteSizeBytes *uint64 `json:"write_size_bytes"`
}

type dockerNetworkStats struct {
	RxBytes uint64 `json:"rx_bytes"`
	TxBytes uint64 `json:"tx_bytes"`
}

type dockerBlkioEntry struct {
	Op    string `json:"op"`
	Value uint64 `json:"value"`
}

type dockerBlkioStats struct {
	IOServiceBytesRecursive []dockerBlkioEntry `json:"io_service_bytes_recursive"`
}

type dockerStats struct {
	Read         string                        `json:"read"`
	PreRead      string                        `json:"preread"`
	OSType       string                        `json:"os_type"`
	NumProcs     uint64                        `json:"num_procs"`
	CPUStats     *dockerCPUStats               `json:"cpu_stats"`
	PreCPUStats  *dockerCPUStats               `json:"precpu_stats"`
	MemoryStats  *dockerMemoryStats            `json:"memory_stats"`
	Networks     map[string]dockerNetworkStats `json:"networks"`
	BlkioStats   *dockerBlkioStats             `json:"blkio_stats"`
	StorageStats *dockerStorageStats           `json:"storage_stats"`
}

// dockerRequest performs one bounded Docker Engine API GET over the
// platform transport (Unix socket on Linux, named pipe on Windows). Responses
// are capped at 8MB and non-2xx statuses are errors.
func (set *Set) dockerRequest(ctx context.Context, timeout time.Duration, path string, target any) error {
	requestCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	transport := &http.Transport{
		DialContext: func(dialCtx context.Context, _, _ string) (net.Conn, error) {
			return dockerDial(dialCtx, set.DockerSocket)
		},
		DisableKeepAlives: true,
	}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport}
	request, err := http.NewRequestWithContext(requestCtx, http.MethodGet, "http://docker/"+dockerAPIVersion+path, nil)
	if err != nil {
		return err
	}
	response, err := client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, dockerMaxResponseBytes+1))
	if err != nil {
		return err
	}
	if len(body) > dockerMaxResponseBytes {
		return fmt.Errorf("Docker response too large")
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return fmt.Errorf("Docker API responded %d", response.StatusCode)
	}
	if err := json.Unmarshal(body, target); err != nil {
		return fmt.Errorf("Docker API returned invalid JSON: %w", err)
	}
	return nil
}

func healthFromStatus(status string) *string {
	switch {
	case strings.Contains(status, "(healthy)"):
		return shared.Ptr("healthy")
	case strings.Contains(status, "(unhealthy)"):
		return shared.Ptr("unhealthy")
	case strings.Contains(status, "(health: starting)"):
		return shared.Ptr("starting")
	default:
		return nil
	}
}

// Containers reads the Docker API over the platform endpoint (Unix socket on
// Linux, named pipe on Windows). Endpoint access is never assumed: unavailable
// or inaccessible Docker is reported as an error for collector status.
func (set *Set) Containers(ctx context.Context) ([]protocol.Container, error) {
	return collectDockerContainers(ctx, set.DockerSocketStatus, set.dockerRequest, &set.docker)
}

func collectDockerContainers(
	ctx context.Context,
	status func() error,
	request func(ctx context.Context, timeout time.Duration, path string, target any) error,
	collector *dockerCollector,
) ([]protocol.Container, error) {
	if err := status(); err != nil {
		return nil, err
	}
	var listed []dockerContainer
	if err := request(ctx, dockerListTimeout, "/containers/json?all=1", &listed); err != nil {
		return nil, err
	}
	if len(listed) > dockerMaxContainers {
		listed = listed[:dockerMaxContainers]
	}
	stats := make([]*dockerStats, len(listed))
	semaphore := make(chan struct{}, dockerStatsConcurrency)
	var wait sync.WaitGroup
	for index, item := range listed {
		if item.State != "running" {
			continue
		}
		wait.Add(1)
		go func(index int, id string) {
			defer wait.Done()
			semaphore <- struct{}{}
			defer func() { <-semaphore }()
			var value dockerStats
			if err := request(ctx, dockerStatsTimeout, "/containers/"+id+"/stats?stream=false", &value); err == nil {
				stats[index] = &value
			}
		}(index, listed[index].ID)
	}
	wait.Wait()
	collector.mu.Lock()
	defer collector.mu.Unlock()
	if collector.previous == nil {
		collector.previous = make(map[string]dockerCPUPair)
	}
	containers := make([]protocol.Container, 0, len(listed))
	seenIDs := make(map[string]struct{}, len(listed))
	for index, item := range listed {
		seenIDs[item.ID] = struct{}{}
		value := stats[index]
		name := item.ID
		if len(item.Names) > 0 {
			name = strings.TrimPrefix(item.Names[0], "/")
		} else if len(name) > 12 {
			name = name[:12]
		}
		container := protocol.Container{
			ID:           shared.TruncateBytes(item.ID, 128),
			Name:         shared.TruncateBytes(name, 256),
			Image:        shared.TruncateBytes(defaultString(item.Image, "unknown"), 512),
			State:        shared.TruncateBytes(defaultString(item.State, "unknown"), 64),
			Status:       shared.NilIfEmpty(shared.TruncateBytes(item.Status, 256)),
			Health:       healthFromStatus(item.Status),
			RestartCount: nil,
			CreatedAt:    nil,
			StartedAt:    nil,
		}
		if item.Created > 0 {
			created := item.Created * 1000
			container.CreatedAt = &created
		}
		if value != nil {
			isWindows := dockerStatsIsWindows(value)
			if value.MemoryStats != nil {
				if isWindows {
					// Docker's Windows stats expose committed/private working set
					// bytes directly (commitbytes/privateworkingset) and have no
					// cgroup memory limit. Do not invent a zero limit or zero
					// usage when those fields are absent.
					if memory, ok := windowsDockerMemoryBytes(value.MemoryStats); ok {
						container.MemoryBytes = shared.Ptr(memory)
					}
				} else {
					usage := value.MemoryStats.Usage
					cache := value.MemoryStats.Stats["inactive_file"]
					if cache == 0 {
						cache = value.MemoryStats.Stats["cache"]
					}
					var memory uint64
					if usage >= cache {
						memory = usage - cache
					}
					container.MemoryBytes = shared.Ptr(int64(memory))
					limit := int64(value.MemoryStats.Limit)
					container.MemoryLimitBytes = &limit
				}
			}
			if value.Networks != nil {
				var rx, tx uint64
				for _, network := range value.Networks {
					rx += network.RxBytes
					tx += network.TxBytes
				}
				container.NetworkRxBytes = shared.Ptr(int64(rx))
				container.NetworkTxBytes = shared.Ptr(int64(tx))
			}
			if isWindows && value.StorageStats != nil {
				// Windows containers report block I/O through storage_stats.
				// Absent counters stay null; explicitly reported zero is valid.
				if value.StorageStats.ReadSizeBytes != nil {
					container.BlockReadBytes = shared.Ptr(int64(*value.StorageStats.ReadSizeBytes))
				}
				if value.StorageStats.WriteSizeBytes != nil {
					container.BlockWriteBytes = shared.Ptr(int64(*value.StorageStats.WriteSizeBytes))
				}
			} else if value.BlkioStats != nil && value.BlkioStats.IOServiceBytesRecursive != nil {
				var readBytes, writeBytes uint64
				var sawRead, sawWrite bool
				for _, entry := range value.BlkioStats.IOServiceBytesRecursive {
					switch entry.Op {
					case "Read":
						readBytes += entry.Value
						sawRead = true
					case "Write":
						writeBytes += entry.Value
						sawWrite = true
					}
				}
				if sawRead {
					container.BlockReadBytes = shared.Ptr(int64(readBytes))
				}
				if sawWrite {
					container.BlockWriteBytes = shared.Ptr(int64(writeBytes))
				}
			}
			if value.CPUStats != nil && value.PreCPUStats != nil {
				total := value.CPUStats.CPUUsage.TotalUsage
				previous := value.PreCPUStats.CPUUsage.TotalUsage
				system := value.CPUStats.SystemCPUUsage
				previousSystem := value.PreCPUStats.SystemCPUUsage
				cpus := value.CPUStats.OnlineCPUs
				if cpus == 0 {
					cpus = 1
				}
				var percent *float64
				if isWindows && value.NumProcs > 0 {
					// Windows reports total_usage in 100ns units and omits the
					// Linux-only system_cpu_usage/online_cpus fields; mirror the
					// Docker CLI formula using the sample timestamps and NumProcs.
					if read, readOK := dockerStatTime(value.Read); readOK {
						if preRead, preOK := dockerStatTime(value.PreRead); preOK && read.After(preRead) && total >= previous {
							intervals := read.Sub(preRead).Nanoseconds() / 100
							if intervals > 0 {
								possible := float64(intervals) * float64(value.NumProcs)
								calculated := (float64(total-previous) / possible) * 100
								percent = &calculated
							}
						}
					}
				}
				if percent == nil {
					var systemDelta uint64
					if system >= previousSystem {
						systemDelta = system - previousSystem
					}
					if systemDelta > 0 && total >= previous {
						calculated := (float64(total-previous) / float64(systemDelta)) * float64(cpus) * 100
						percent = &calculated
					} else if prior, ok := collector.previous[item.ID]; ok && system > prior.system && total >= prior.cpu {
						calculated := (float64(total-prior.cpu) / float64(system-prior.system)) * float64(cpus) * 100
						percent = &calculated
					}
				}
				if percent != nil {
					rounded := round2(*percent)
					container.CPUPct = &rounded
				}
				collector.previous[item.ID] = dockerCPUPair{cpu: total, system: system}
			}
		}
		containers = append(containers, container)
	}
	for id := range collector.previous {
		if _, ok := seenIDs[id]; !ok {
			delete(collector.previous, id)
		}
	}
	return containers, nil
}

// normalizeDockerPipeEndpoint accepts a raw Windows named pipe path or an
// npipe:// Docker endpoint and returns the canonical \\.\pipe\<name> form.
// Unsupported schemes (unix://, tcp://, ...) and malformed paths are rejected.
func normalizeDockerPipeEndpoint(raw string) (string, bool) {
	value := strings.TrimSpace(raw)
	if value == "" || strings.ContainsRune(value, 0) {
		return "", false
	}
	lower := strings.ToLower(value)
	switch {
	case strings.HasPrefix(lower, "npipe://"):
		value = value[len("npipe://"):]
	case strings.Contains(value, "://"):
		return "", false
	}
	value = strings.ReplaceAll(value, "/", `\`)
	const canonicalPrefix = `\\.\pipe\`
	lowerValue := strings.ToLower(value)
	if strings.HasPrefix(lowerValue, `.\pipe\`) {
		value = canonicalPrefix + value[len(`.\pipe\`):]
		lowerValue = strings.ToLower(value)
	}
	if !strings.HasPrefix(lowerValue, canonicalPrefix) {
		return "", false
	}
	name := value[len(canonicalPrefix):]
	if name == "" || strings.ContainsAny(name, `\/`) {
		return "", false
	}
	return canonicalPrefix + name, true
}

func dockerStatsIsWindows(value *dockerStats) bool {
	if value == nil {
		return false
	}
	if strings.EqualFold(value.OSType, "windows") || value.NumProcs > 0 {
		return true
	}
	// Older daemons omit os_type; Windows stats use the direct commit/working
	// set fields instead of Linux cgroup usage/stats.
	if value.MemoryStats != nil && value.MemoryStats.Usage == 0 && len(value.MemoryStats.Stats) == 0 &&
		(value.MemoryStats.Commit > 0 || value.MemoryStats.CommitPeak > 0 || value.MemoryStats.PrivateWorkingSet > 0) {
		return true
	}
	return false
}

func windowsDockerMemoryBytes(stats *dockerMemoryStats) (int64, bool) {
	if stats == nil {
		return 0, false
	}
	// Match the Docker CLI on Windows: report private working set when
	// present, falling back to committed memory, and leave memory null when
	// neither counter was reported.
	if stats.PrivateWorkingSet > 0 {
		return int64(stats.PrivateWorkingSet), true
	}
	if stats.Commit > 0 {
		return int64(stats.Commit), true
	}
	return 0, false
}

func dockerStatTime(value string) (time.Time, bool) {
	if value == "" {
		return time.Time{}, false
	}
	parsed, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return time.Time{}, false
	}
	return parsed, true
}

func defaultString(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}

func round2(value float64) float64 {
	return float64(int64(value*100+0.5)) / 100
}
