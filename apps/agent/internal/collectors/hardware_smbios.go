package collectors

import (
	"encoding/binary"
	"strings"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

type parsedSMBIOS struct {
	BIOSVendor         string
	BIOSVersion        string
	BIOSDate           string
	SystemManufacturer string
	SystemProductName  string
	SystemVersion      string
	BoardManufacturer  string
	BoardProduct       string
	BoardVersion       string
	MemoryModules      []protocol.MemoryModule
}

// parseSMBIOS parses the table returned by GetSystemFirmwareTable('RSMB', 0).
// Only non-identifying inventory fields are extracted; serial numbers and
// UUIDs are never read.
func parseSMBIOS(raw []byte) parsedSMBIOS {
	var result parsedSMBIOS
	if len(raw) < 8 {
		return result
	}
	tableLength := int(binary.LittleEndian.Uint32(raw[4:]))
	if tableLength <= 0 || tableLength > len(raw)-8 {
		tableLength = len(raw) - 8
	}
	table := raw[8 : 8+tableLength]
	for offset := 0; offset+4 <= len(table); {
		structureType := table[offset]
		length := int(table[offset+1])
		if length < 4 || offset+length > len(table) {
			break
		}
		formatted := table[offset : offset+length]
		stringsList, next := parseSMBIOSStrings(table, offset+length)
		if next <= offset {
			break
		}
		stringAt := func(index byte) string {
			if index == 0 {
				return ""
			}
			position := int(index) - 1
			if position < 0 || position >= len(stringsList) {
				return ""
			}
			return strings.TrimSpace(stringsList[position])
		}
		switch structureType {
		case 0:
			if length > 4 {
				result.BIOSVendor = stringAt(formatted[4])
			}
			if length > 5 {
				result.BIOSVersion = stringAt(formatted[5])
			}
			if length > 8 {
				result.BIOSDate = stringAt(formatted[8])
			}
		case 1:
			if length > 4 {
				result.SystemManufacturer = stringAt(formatted[4])
			}
			if length > 5 {
				result.SystemProductName = stringAt(formatted[5])
			}
			if length > 6 {
				result.SystemVersion = stringAt(formatted[6])
			}
		case 2:
			if length > 4 {
				result.BoardManufacturer = stringAt(formatted[4])
			}
			if length > 5 {
				result.BoardProduct = stringAt(formatted[5])
			}
			if length > 6 {
				result.BoardVersion = stringAt(formatted[6])
			}
		case 17:
			if len(result.MemoryModules) < 64 {
				if module, ok := parseSMBIOSMemoryModule(formatted, stringAt); ok {
					result.MemoryModules = append(result.MemoryModules, module)
				}
			}
		case 127:
			return result
		}
		if next >= len(table) {
			break
		}
		offset = next
	}
	return result
}

// parseSMBIOSStrings parses the string-set starting at start and returns the
// strings plus the offset of the next structure. The string-set is terminated
// by an additional NUL byte after the final NUL-terminated string.
func parseSMBIOSStrings(table []byte, start int) ([]string, int) {
	var stringsList []string
	current := start
	for position := start; position < len(table); position++ {
		if table[position] != 0 {
			continue
		}
		if position == current {
			if len(stringsList) == 0 && position+1 < len(table) && table[position+1] == 0 {
				return stringsList, position + 2
			}
			return stringsList, position + 1
		}
		stringsList = append(stringsList, string(table[current:position]))
		current = position + 1
	}
	return stringsList, len(table)
}

func parseSMBIOSMemoryModule(formatted []byte, stringAt func(byte) string) (protocol.MemoryModule, bool) {
	if len(formatted) < 0x0E {
		return protocol.MemoryModule{}, false
	}
	sizeField := binary.LittleEndian.Uint16(formatted[0x0C:])
	if sizeField == 0 {
		return protocol.MemoryModule{}, false
	}
	var sizeBytes *int64
	switch {
	case sizeField == 0x7FFF:
		if len(formatted) >= 0x20 {
			extended := binary.LittleEndian.Uint32(formatted[0x1C:])
			megabytes := int64(extended & 0x7FFFFFFF)
			if megabytes > 0 {
				sizeBytes = megabytesToBytes(megabytes)
			}
		}
	case sizeField == 0xFFFF:
		sizeBytes = nil
	case sizeField&0x8000 != 0:
		kilobytes := int64(sizeField & 0x7FFF)
		if kilobytes > 0 {
			value := kilobytes * 1024
			sizeBytes = &value
		}
	default:
		sizeBytes = megabytesToBytes(int64(sizeField))
	}
	var locator *string
	if len(formatted) > 0x10 {
		if value := strings.TrimSpace(stringAt(formatted[0x10])); value != "" {
			locator = &value
		}
	}
	var memoryType *string
	if len(formatted) > 0x12 {
		if name := smbiosMemoryTypeName(formatted[0x12]); name != "" {
			memoryType = &name
		}
	}
	var speedMhz *int64
	if len(formatted) >= 0x17 {
		speedValue := int64(binary.LittleEndian.Uint16(formatted[0x15:]))
		if len(formatted) >= 0x22 {
			configured := int64(binary.LittleEndian.Uint16(formatted[0x20:]))
			if configured > 0 && configured != 0xFFFF {
				speedValue = configured
			}
		}
		if speedValue > 0 && speedValue != 0xFFFF {
			speedMhz = &speedValue
		}
	}
	if sizeBytes == nil && memoryType == nil && speedMhz == nil && locator == nil {
		return protocol.MemoryModule{}, false
	}
	return protocol.MemoryModule{
		SizeBytes: sizeBytes,
		Type:      memoryType,
		SpeedMhz:  speedMhz,
		Locator:   locator,
	}, true
}

func megabytesToBytes(megabytes int64) *int64 {
	if megabytes <= 0 {
		return nil
	}
	if megabytes > maxInt64Value/(1024*1024) {
		value := maxInt64Value
		return &value
	}
	value := megabytes * 1024 * 1024
	return &value
}

func smbiosMemoryTypeName(code byte) string {
	switch code {
	case 0x01:
		return "Other"
	case 0x02:
		return "Unknown"
	case 0x03:
		return "DRAM"
	case 0x04:
		return "EDRAM"
	case 0x05:
		return "VRAM"
	case 0x06:
		return "SRAM"
	case 0x07:
		return "RAM"
	case 0x08:
		return "ROM"
	case 0x09:
		return "Flash"
	case 0x0A:
		return "EEPROM"
	case 0x0B:
		return "FEPROM"
	case 0x0C:
		return "EPROM"
	case 0x0D:
		return "CDRAM"
	case 0x0E:
		return "3DRAM"
	case 0x0F:
		return "SDRAM"
	case 0x10:
		return "SGRAM"
	case 0x11:
		return "RDRAM"
	case 0x12:
		return "DDR"
	case 0x13:
		return "DDR2"
	case 0x14:
		return "DDR2 FB-DIMM"
	case 0x18:
		return "DDR3"
	case 0x19:
		return "FBD2"
	case 0x1A:
		return "DDR4"
	case 0x1B:
		return "LPDDR"
	case 0x1C:
		return "LPDDR2"
	case 0x1D:
		return "LPDDR3"
	case 0x1E:
		return "LPDDR4"
	case 0x1F:
		return "Logical non-volatile device"
	case 0x20:
		return "HBM"
	case 0x21:
		return "HBM2"
	case 0x22:
		return "DDR5"
	case 0x23:
		return "LPDDR5"
	case 0x24:
		return "HBM3"
	default:
		return ""
	}
}
