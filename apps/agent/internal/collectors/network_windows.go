//go:build windows

package collectors

import (
	"net"
	"runtime"
	"sort"
	"strings"
	"unsafe"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"golang.org/x/sys/windows"
)

type windowsAdapterInfo struct {
	friendlyName string
	description  string
	addresses    []string
	mac          string
	mtu          uint32
	receiveLink  uint64
	transmitLink uint64
	ifType       uint32
}

// Network enumerates Windows interfaces via the native IP Helper table and
// derives rates from the previous sample keyed by the stable interface GUID.
func (set *Set) Network() ([]protocol.NetworkInterfaceSample, error) {
	readings, err := windowsNetworkReadings()
	if err != nil {
		return nil, err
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

func windowsNetworkReadings() ([]networkReading, error) {
	var table *windows.MibIfTable2
	if err := windows.GetIfTable2Ex(windows.MibIfTableNormal, &table); err != nil {
		return nil, err
	}
	if table == nil {
		return []networkReading{}, nil
	}
	defer windows.FreeMibTable(unsafe.Pointer(table))
	adapterInfo, _ := windowsAdapterAddresses()
	entryCount := int(table.NumEntries)
	if entryCount > 4096 {
		entryCount = 4096
	}
	if entryCount == 0 {
		return []networkReading{}, nil
	}
	rows := unsafe.Slice(&table.Table[0], entryCount)
	readings := make([]networkReading, 0, len(rows))
	for index := range rows {
		row := &rows[index]
		alias := strings.TrimSpace(windows.UTF16ToString(row.Alias[:]))
		description := strings.TrimSpace(windows.UTF16ToString(row.Description[:]))
		info, hasInfo := adapterInfo[row.InterfaceIndex]
		if hasInfo {
			if alias == "" {
				alias = info.friendlyName
			}
			if description == "" {
				description = info.description
			}
		}
		guid := row.InterfaceGuid
		stableID := formatInterfaceGUID(guid.Data1, guid.Data2, guid.Data3, guid.Data4)
		if stableID == "" {
			if alias != "" {
				stableID = alias
			} else if description != "" {
				stableID = description
			}
		}
		if stableID == "" {
			continue
		}
		addresses := []string(nil)
		if hasInfo && len(info.addresses) > 0 {
			addresses = info.addresses
		}
		linkUp := row.OperStatus == uint32(windows.IfOperStatusUp)
		receiveLink := row.ReceiveLinkSpeed
		transmitLink := row.TransmitLinkSpeed
		if hasInfo {
			if receiveLink == 0 {
				receiveLink = info.receiveLink
			}
			if transmitLink == 0 {
				transmitLink = info.transmitLink
			}
		}
		ifType := row.Type
		if ifType == 0 && hasInfo {
			ifType = info.ifType
		}
		mtu := row.Mtu
		if mtu == 0 && hasInfo {
			mtu = info.mtu
		}
		mac := ""
		if hasInfo && info.mac != "" {
			mac = info.mac
		} else if length := row.PhysicalAddressLength; length > 0 && int(length) <= len(row.PhysicalAddress) {
			mac = net.HardwareAddr(append([]byte(nil), row.PhysicalAddress[:length]...)).String()
		}
		readings = append(readings, networkReading{
			ID:          stableID,
			Name:        alias,
			Description: description,
			IfType:      ifType,
			RxBytes:     filesystemClampUint64ToInt64(row.InOctets),
			TxBytes:     filesystemClampUint64ToInt64(row.OutOctets),
			RxPackets:   saturatingSumUint64ToInt64(row.InUcastPkts, row.InNUcastPkts),
			TxPackets:   saturatingSumUint64ToInt64(row.OutUcastPkts, row.OutNUcastPkts),
			RxErrors:    filesystemClampUint64ToInt64(row.InErrors),
			TxErrors:    filesystemClampUint64ToInt64(row.OutErrors),
			RxDropped:   filesystemClampUint64ToInt64(row.InDiscards),
			TxDropped:   filesystemClampUint64ToInt64(row.OutDiscards),
			LinkUp:      boolPtr(linkUp),
			SpeedMbps:   linkSpeedMbps(receiveLink, transmitLink),
			Addresses:   addresses,
			MTU:         mtu,
			MAC:         mac,
		})
	}
	sort.SliceStable(readings, func(left, right int) bool {
		if readings[left].ID != readings[right].ID {
			return readings[left].ID < readings[right].ID
		}
		return readings[left].Name < readings[right].Name
	})
	if len(readings) > 256 {
		readings = readings[:256]
	}
	return readings, nil
}

func windowsAdapterAddresses() (map[uint32]windowsAdapterInfo, error) {
	result := make(map[uint32]windowsAdapterInfo)
	flags := uint32(windows.GAA_FLAG_SKIP_ANYCAST | windows.GAA_FLAG_SKIP_MULTICAST | windows.GAA_FLAG_SKIP_DNS_SERVER)
	var size uint32
	err := windows.GetAdaptersAddresses(windows.AF_UNSPEC, flags, 0, nil, &size)
	for attempt := 0; attempt < 4; attempt++ {
		if err == windows.ERROR_NO_DATA {
			return result, nil
		}
		if err != nil && err != windows.ERROR_BUFFER_OVERFLOW {
			return result, err
		}
		if size == 0 {
			return result, nil
		}
		buffer := make([]byte, size)
		first := (*windows.IpAdapterAddresses)(unsafe.Pointer(&buffer[0]))
		err = windows.GetAdaptersAddresses(windows.AF_UNSPEC, flags, 0, first, &size)
		if err == nil {
			for adapter := first; adapter != nil; adapter = adapter.Next {
				info := windowsAdapterInfo{
					friendlyName: strings.TrimSpace(windows.UTF16PtrToString(adapter.FriendlyName)),
					description:  strings.TrimSpace(windows.UTF16PtrToString(adapter.Description)),
					mtu:          adapter.Mtu,
					ifType:       adapter.IfType,
					receiveLink:  adapter.ReceiveLinkSpeed,
					transmitLink: adapter.TransmitLinkSpeed,
				}
				if adapter.PhysicalAddressLength > 0 && int(adapter.PhysicalAddressLength) <= len(adapter.PhysicalAddress) {
					info.mac = net.HardwareAddr(append([]byte(nil), adapter.PhysicalAddress[:adapter.PhysicalAddressLength]...)).String()
				}
				for unicast := adapter.FirstUnicastAddress; unicast != nil; unicast = unicast.Next {
					if len(info.addresses) >= 64 {
						break
					}
					ip := unicast.Address.IP()
					if ip == nil {
						continue
					}
					text := strings.TrimSpace(ip.String())
					if text == "" || text == "<nil>" {
						continue
					}
					info.addresses = append(info.addresses, text)
				}
				sort.Strings(info.addresses)
				result[adapter.IfIndex] = info
			}
			runtime.KeepAlive(buffer)
			return result, nil
		}
		if err == windows.ERROR_NO_DATA {
			return result, nil
		}
		if err != windows.ERROR_BUFFER_OVERFLOW {
			return result, err
		}
	}
	return result, err
}
