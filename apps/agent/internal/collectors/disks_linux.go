//go:build linux

package collectors

import (
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

var (
	diskExcluded = regexp.MustCompile(`^(loop|ram|zram|fd|sr|dm-|md|nbd)`)
	diskAccepted = []*regexp.Regexp{
		regexp.MustCompile(`^nvme\d+n\d+$`),
		regexp.MustCompile(`^sd[a-z]+$`),
		regexp.MustCompile(`^vd[a-z]+$`),
		regexp.MustCompile(`^xvd[a-z]+$`),
		regexp.MustCompile(`^mmcblk\d+$`),
	}
)

type diskStatEntry struct {
	device      string
	readBytes   int64
	writeBytes  int64
	readOps     int64
	writeOps    int64
	readTimeMs  int64
	writeTimeMs int64
	inProgress  int64
	ioTimeMs    int64
}

func parseDiskstats(raw string) []diskStatEntry {
	entries := make([]diskStatEntry, 0, 16)
	for _, line := range strings.Split(raw, "\n") {
		parts := strings.Fields(line)
		if len(parts) < 14 {
			continue
		}
		device := parts[2]
		if diskExcluded.MatchString(device) {
			continue
		}
		accepted := false
		for _, pattern := range diskAccepted {
			if pattern.MatchString(device) {
				accepted = true
				break
			}
		}
		if !accepted {
			continue
		}
		number := func(index int) (int64, bool) {
			if index >= len(parts) {
				return 0, false
			}
			value, err := strconv.ParseInt(parts[index], 10, 64)
			return value, err == nil
		}
		// Linux /proc/diskstats (fields 1-based): 4 reads completed, 6 sectors
		// read, 7 ms reading, 8 writes completed, 10 sectors written, 11 ms
		// writing, 12 I/Os currently in progress, 13 ms doing I/O.
		readOps, ok1 := number(3)
		sectorsRead, ok2 := number(5)
		readTime, ok3 := number(6)
		writeOps, ok4 := number(7)
		sectorsWritten, ok5 := number(9)
		writeTime, ok6 := number(10)
		inProgress, ok7 := number(11)
		ioTime, ok8 := number(12)
		if !(ok1 && ok2 && ok3 && ok4 && ok5 && ok6 && ok7 && ok8) {
			continue
		}
		entries = append(entries, diskStatEntry{
			device:      device,
			readBytes:   sectorsRead * 512,
			writeBytes:  sectorsWritten * 512,
			readOps:     readOps,
			writeOps:    writeOps,
			readTimeMs:  readTime,
			writeTimeMs: writeTime,
			inProgress:  inProgress,
			ioTimeMs:    ioTime,
		})
	}
	sort.Slice(entries, func(left, right int) bool { return entries[left].device < entries[right].device })
	return entries
}

// Disks reads /proc/diskstats and derives per-device rates from the previous
// sample. Counters are cumulative; rates are null until two samples exist.
func (set *Set) Disks() ([]protocol.DiskSample, error) {
	raw, err := readFile(set.path("/proc/diskstats"))
	if err != nil {
		return nil, err
	}
	entries := parseDiskstats(raw)
	readings := make([]diskReading, 0, len(entries))
	for _, entry := range entries {
		model := readOptionalTrimmed(set.path("/sys/block/" + entry.device + "/device/model"))
		var queueLength *float64
		if entry.inProgress >= 0 {
			queueLength = floatPtr(float64(entry.inProgress))
		}
		readings = append(readings, diskReading{
			device:       entry.device,
			readBytes:    entry.readBytes,
			writeBytes:   entry.writeBytes,
			readOps:      entry.readOps,
			writeOps:     entry.writeOps,
			readTimeNs:   entry.readTimeMs * int64(time.Millisecond),
			writeTimeNs:  entry.writeTimeMs * int64(time.Millisecond),
			ioTimeNs:     entry.ioTimeMs * int64(time.Millisecond),
			timeReliable: true,
			queueLength:  queueLength,
			model:        model,
		})
	}
	now := set.nowMillis()
	collector := &set.disk
	collector.mu.Lock()
	defer collector.mu.Unlock()
	if collector.previous == nil {
		collector.previous = make(map[string]diskCounters)
	}
	return deriveDiskSamples(now, readings, collector.previous), nil
}
