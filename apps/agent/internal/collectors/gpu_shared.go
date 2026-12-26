package collectors

import (
	"context"
	"errors"
	"math"
	"strconv"
	"strings"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

// ErrNvidiaSMIUnavailable is wrapped by DependencyMissing when nvidia-smi
// cannot be located on Linux or Windows. GPU inventory itself comes from the
// hardware collector; only live GPU metrics depend on nvidia-smi.
var ErrNvidiaSMIUnavailable = errors.New("nvidia-smi is unavailable")

var nvidiaSMIQueryArgs = []string{
	"--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw",
	"--format=csv,noheader,nounits",
}

// GPUs collects live NVIDIA GPU metrics. It reports an error when nvidia-smi
// is unavailable; it never invents zero utilization. Parsing and field bounds
// are shared between Linux and Windows.
func (set *Set) GPUs(ctx context.Context) ([]protocol.GpuSample, error) {
	output, err := set.nvidiaSMIOutput(ctx)
	if err != nil {
		return nil, err
	}
	return parseNvidiaSMISamples(output), nil
}

func parseNvidiaSMISamples(output []byte) []protocol.GpuSample {
	samples := make([]protocol.GpuSample, 0, 2)
	trimmed := strings.TrimSpace(string(output))
	if trimmed == "" {
		return samples
	}
	for _, line := range strings.Split(trimmed, "\n") {
		parts := strings.Split(line, ",")
		if len(parts) < 7 {
			continue
		}
		for index := range parts {
			parts[index] = strings.TrimSpace(parts[index])
		}
		index, _ := strconv.Atoi(parts[0])
		name := parts[1]
		if name == "" {
			name = "GPU"
		}
		memoryUsed := nvidiaNumber(parts[3])
		memoryTotal := nvidiaNumber(parts[4])
		if memoryUsed != nil {
			value := *memoryUsed * 1024 * 1024
			memoryUsed = &value
		}
		if memoryTotal != nil {
			value := *memoryTotal * 1024 * 1024
			memoryTotal = &value
		}
		samples = append(samples, protocol.GpuSample{
			Index:            index,
			Name:             shared.TruncateBytes(name, 256),
			UtilizationPct:   nvidiaNumber(parts[2]),
			MemoryUsedBytes:  memoryUsed,
			MemoryTotalBytes: memoryTotal,
			TemperatureC:     nvidiaNumber(parts[5]),
			PowerWatts:       nvidiaNumber(parts[6]),
		})
		if len(samples) >= 32 {
			break
		}
	}
	return samples
}

func nvidiaNumber(value string) *float64 {
	if value == "" || value == "[N/A]" || value == "[Not Supported]" || value == "N/A" {
		return nil
	}
	parsed, err := strconv.ParseFloat(value, 64)
	if err != nil || math.IsNaN(parsed) || math.IsInf(parsed, 0) {
		return nil
	}
	return &parsed
}

// nvidiaSMIWindowsLocations returns the standard Windows locations where
// nvidia-smi.exe is installed by NVIDIA drivers. Service accounts may lack a
// complete PATH, so System32 and NVIDIA NVSMI directories are checked in
// addition to PATH. No download or installation is ever attempted.
func nvidiaSMIWindowsLocations(getenv func(string) string) []string {
	var directories []string
	seen := make(map[string]struct{})
	addDir := func(dir string) {
		dir = strings.TrimSpace(dir)
		if dir == "" {
			return
		}
		dir = strings.TrimRight(dir, `\/`)
		if dir == "" {
			return
		}
		key := strings.ToLower(dir)
		if _, ok := seen[key]; ok {
			return
		}
		seen[key] = struct{}{}
		directories = append(directories, dir)
	}
	// Directories here are final directories containing nvidia-smi.exe.
	for _, name := range []string{"ProgramW6432", "ProgramFiles", "PROGRAMFILES"} {
		if base := strings.TrimSpace(getenv(name)); base != "" {
			addDir(strings.TrimRight(base, `\/`) + `\NVIDIA Corporation\NVSMI`)
		}
	}
	addDir(`C:\Program Files\NVIDIA Corporation\NVSMI`)
	for _, name := range []string{"ProgramFiles(x86)", "PROGRAMFILES(X86)"} {
		if base := strings.TrimSpace(getenv(name)); base != "" {
			addDir(strings.TrimRight(base, `\/`) + `\NVIDIA Corporation\NVSMI`)
		}
	}
	addDir(`C:\Program Files (x86)\NVIDIA Corporation\NVSMI`)
	systemRoots := []string{}
	for _, name := range []string{"SystemRoot", "SYSTEMROOT", "windir"} {
		if value := strings.TrimSpace(getenv(name)); value != "" {
			systemRoots = append(systemRoots, strings.TrimRight(value, `\/`)+`\System32`)
		}
	}
	systemRoots = append(systemRoots, `C:\Windows\System32`)
	for _, dir := range systemRoots {
		addDir(dir)
	}
	return directories
}
