// Package collectors implements the Linux collectors used by the Go agent.
//
// Collectors never share mutable timer state with the WebSocket/heartbeat
// goroutines. The runtime gives each call a deadline and runs unrelated
// collectors in independent loops.
package collectors

import (
	"context"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Set owns the stateful collectors (CPU deltas, disk rates, network rates and
// process CPU history). A Set is safe for one runtime and is not shared across
// agent identities.
type Set struct {
	Root         string
	MountsPath   string
	DockerSocket string
	Now          func() time.Time

	cpu       cpuCollector
	disk      diskCollector
	network   networkCollector
	processes processCollector
	docker    dockerCollector
}

// NewSet creates a collector set rooted at the real Linux filesystem.
func NewSet() *Set {
	set := &Set{
		DockerSocket: dockerSocketFromEnv(),
		Now:          time.Now,
	}
	return set
}

func (set *Set) path(value string) string {
	if set.Root == "" || set.Root == "/" {
		return value
	}
	return filepath.Join(set.Root, value)
}

func (set *Set) nowMillis() int64 {
	if set.Now == nil {
		return time.Now().UnixMilli()
	}
	return set.Now().UnixMilli()
}

func (set *Set) lookPath(name string) (string, error) {
	return exec.LookPath(name)
}

func readFile(path string) (string, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

func readTrimmed(path string) (string, error) {
	raw, err := readFile(path)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(raw), nil
}

func readOptionalTrimmed(path string) *string {
	value, err := readTrimmed(path)
	if err != nil || value == "" {
		return nil
	}
	return &value
}

func readOptionalFloat(path string) *float64 {
	value, err := readTrimmed(path)
	if err != nil || value == "" {
		return nil
	}
	fields := strings.Fields(value)
	if len(fields) == 0 {
		return nil
	}
	parsed, err := strconv.ParseFloat(fields[0], 64)
	if err != nil || math.IsNaN(parsed) || math.IsInf(parsed, 0) {
		return nil
	}
	return &parsed
}

type cpuTimes struct {
	User    float64
	Nice    float64
	System  float64
	Idle    float64
	Iowait  float64
	IRQ     float64
	SoftIRQ float64
	Steal   float64
}

func parseProcStatLine(line string) (string, cpuTimes, bool) {
	parts := strings.Fields(strings.TrimSpace(line))
	if len(parts) < 5 {
		return "", cpuTimes{}, false
	}
	values := make([]float64, 0, 8)
	for _, part := range parts[1:] {
		value, err := strconv.ParseFloat(part, 64)
		if err != nil {
			return "", cpuTimes{}, false
		}
		values = append(values, value)
	}
	get := func(index int) float64 {
		if index < len(values) {
			return values[index]
		}
		return 0
	}
	return parts[0], cpuTimes{
		User:    get(0),
		Nice:    get(1),
		System:  get(2),
		Idle:    get(3),
		Iowait:  get(4),
		IRQ:     get(5),
		SoftIRQ: get(6),
		Steal:   get(7),
	}, true
}

func totalCPU(times cpuTimes) float64 {
	return times.User + times.Nice + times.System + times.Idle + times.Iowait + times.IRQ + times.SoftIRQ + times.Steal
}

func cpuUsage(previous, current cpuTimes) *float64 {
	totalDelta := totalCPU(current) - totalCPU(previous)
	if totalDelta <= 0 {
		return nil
	}
	idleDelta := current.Idle + current.Iowait - previous.Idle - previous.Iowait
	usage := ((totalDelta - idleDelta) / totalDelta) * 100
	if usage < 0 {
		usage = 0
	}
	if usage > 100 {
		usage = 100
	}
	return &usage
}

func commandContext(ctx context.Context, timeout time.Duration, name string, args ...string) ([]byte, error) {
	commandCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	command := exec.CommandContext(commandCtx, name, args...)
	return command.Output()
}
