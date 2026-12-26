//go:build linux

package collectors

import (
	"strconv"
	"strings"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

// Memory reads /proc/meminfo. Values absent from the kernel are reported as
// null where the protocol allows it rather than as fabricated zeroes.
func (set *Set) Memory() (protocol.MemorySample, error) {
	raw, err := readFile(set.path("/proc/meminfo"))
	if err != nil {
		return protocol.MemorySample{}, err
	}
	values := make(map[string]int64)
	for _, line := range strings.Split(raw, "\n") {
		key, value, found := strings.Cut(line, ":")
		if !found {
			continue
		}
		fields := strings.Fields(value)
		if len(fields) == 0 {
			continue
		}
		parsed, parseErr := strconv.ParseInt(fields[0], 10, 64)
		if parseErr != nil {
			continue
		}
		// /proc/meminfo values are in kB.
		values[strings.TrimSpace(key)] = parsed * 1024
	}
	total, ok := values["MemTotal"]
	if !ok || total <= 0 {
		return protocol.MemorySample{}, collectorError("MemTotal is unavailable in /proc/meminfo")
	}
	free := values["MemFree"]
	available, hasAvailable := values["MemAvailable"]
	if !hasAvailable {
		available = free
	}
	used := total - available
	if used < 0 {
		used = 0
	}
	sample := protocol.MemorySample{
		TotalBytes:     total,
		UsedBytes:      used,
		AvailableBytes: available,
		SwapTotalBytes: values["SwapTotal"],
	}
	swapFree := values["SwapFree"]
	sample.SwapUsedBytes = sample.SwapTotalBytes - swapFree
	if sample.SwapUsedBytes < 0 {
		sample.SwapUsedBytes = 0
	}
	if cached, ok := values["Cached"]; ok {
		sample.CachedBytes = shared.Ptr(cached)
	}
	if buffers, ok := values["Buffers"]; ok {
		sample.BuffersBytes = shared.Ptr(buffers)
	}
	return sample, nil
}
