//go:build linux

package collectors

import (
	"net"
	"strconv"
	"strings"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

type netDevEntry struct {
	name      string
	rxBytes   int64
	rxPackets int64
	rxErrors  int64
	rxDropped int64
	txBytes   int64
	txPackets int64
	txErrors  int64
	txDropped int64
}

func parseProcNetDev(raw string) []netDevEntry {
	entries := make([]netDevEntry, 0, 16)
	for _, line := range strings.Split(raw, "\n") {
		colon := strings.IndexByte(line, ':')
		if colon < 0 {
			continue
		}
		name := strings.TrimSpace(line[:colon])
		if name == "" || strings.Contains(name, "|") {
			continue
		}
		fields := strings.Fields(line[colon+1:])
		if len(fields) < 16 {
			continue
		}
		values := make([]int64, 16)
		valid := true
		for index := 0; index < 16; index++ {
			value, err := strconv.ParseInt(fields[index], 10, 64)
			if err != nil {
				valid = false
				break
			}
			values[index] = value
		}
		if !valid {
			continue
		}
		entries = append(entries, netDevEntry{
			name:      name,
			rxBytes:   values[0],
			rxPackets: values[1],
			rxErrors:  values[2],
			rxDropped: values[3],
			txBytes:   values[8],
			txPackets: values[9],
			txErrors:  values[10],
			txDropped: values[11],
		})
	}
	return entries
}

func interfaceAddresses() map[string][]string {
	result := make(map[string][]string)
	interfaces, err := net.Interfaces()
	if err != nil {
		return result
	}
	for _, iface := range interfaces {
		addresses, addrErr := iface.Addrs()
		if addrErr != nil {
			continue
		}
		collected := make([]string, 0, len(addresses))
		for _, address := range addresses {
			switch value := address.(type) {
			case *net.IPNet:
				collected = append(collected, value.IP.String())
			case *net.IPAddr:
				collected = append(collected, value.IP.String())
			default:
				collected = append(collected, address.String())
			}
			if len(collected) >= 64 {
				break
			}
		}
		result[iface.Name] = collected
	}
	return result
}

// Network collects interface counters, link state, addresses and rates.
func (set *Set) Network() ([]protocol.NetworkInterfaceSample, error) {
	raw, err := readFile(set.path("/proc/net/dev"))
	if err != nil {
		return nil, err
	}
	entries := parseProcNetDev(raw)
	addresses := interfaceAddresses()
	readings := make([]networkReading, 0, len(entries))
	for _, entry := range entries {
		var linkUp *bool
		if operstate, err := readTrimmed(set.path("/sys/class/net/" + entry.name + "/operstate")); err == nil {
			linkUp = boolPtr(operstate == "up")
		}
		var speed *float64
		if value := readOptionalFloat(set.path("/sys/class/net/" + entry.name + "/speed")); value != nil && *value > 0 {
			speed = value
		}
		readings = append(readings, networkReading{
			ID:        entry.name,
			Name:      entry.name,
			RxBytes:   entry.rxBytes,
			TxBytes:   entry.txBytes,
			RxPackets: entry.rxPackets,
			TxPackets: entry.txPackets,
			RxErrors:  entry.rxErrors,
			TxErrors:  entry.txErrors,
			RxDropped: entry.rxDropped,
			TxDropped: entry.txDropped,
			LinkUp:    linkUp,
			SpeedMbps: speed,
			Addresses: addresses[entry.name],
		})
	}
	now := set.nowMillis()
	collector := &set.network
	collector.mu.Lock()
	defer collector.mu.Unlock()
	if collector.previous == nil {
		collector.previous = make(map[string]networkCounters)
	}
	return buildNetworkSamples(now, readings, collector.previous), nil
}
