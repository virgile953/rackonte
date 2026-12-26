package collectors

import (
	"context"
	"encoding/binary"
	"math"
	"strconv"
	"strings"
	"unicode"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

var hardwarePlaceholders = map[string]struct{}{
	"":                        {},
	"unknown":                 {},
	"none":                    {},
	"n/a":                     {},
	"na":                      {},
	"not available":           {},
	"not applicable":          {},
	"not specified":           {},
	"not installed":           {},
	"not present":             {},
	"unspecified":             {},
	"oem":                     {},
	"o.e.m.":                  {},
	"o.e.m":                   {},
	"oem default":             {},
	"oem string":              {},
	"default":                 {},
	"default string":          {},
	"to be filled by o.e.m.":  {},
	"to be filled by o.e.m":   {},
	"to be filled by oem":     {},
	"to be filled by oem.":    {},
	"filled by o.e.m.":        {},
	"filled by o.e.m":         {},
	"system manufacturer":     {},
	"system product name":     {},
	"system version":          {},
	"system family":           {},
	"system sku":              {},
	"system serial number":    {},
	"disk drive":              {},
	"base board":              {},
	"base board product name": {},
	"base board version":      {},
	"baseboard":               {},
	"bios":                    {},
	"bios version":            {},
	"invalid":                 {},
	"uninitialized":           {},
	"some string":             {},
	"please change me":        {},
	"product name":            {},
	"manufacturer":            {},
	"x.x":                     {},
	"0.0":                     {},
	"00000000":                {},
	"0123456789":              {},
}

// normalizeHardwareString trims firmware/registry strings and turns common OEM
// placeholder values into nil instead of reporting them as hardware facts.
func normalizeHardwareString(value string) *string {
	value = cleanWindowsText(value)
	if value == "" {
		return nil
	}
	lower := strings.ToLower(value)
	if _, placeholder := hardwarePlaceholders[lower]; placeholder {
		return nil
	}
	if trimmed := strings.TrimSuffix(lower, "."); trimmed != lower {
		if _, placeholder := hardwarePlaceholders[trimmed]; placeholder {
			return nil
		}
	}
	copy := value
	return &copy
}

func normalizedTruncateOptional(value string, max int) *string {
	normalized := normalizeHardwareString(value)
	if normalized == nil {
		return nil
	}
	truncated := shared.TruncateBytes(*normalized, max)
	return &truncated
}

func firstHardwareString(max int, values ...string) *string {
	for _, value := range values {
		if normalized := normalizedTruncateOptional(value, max); normalized != nil {
			return normalized
		}
	}
	return nil
}

func firstHardwareText(values ...string) string {
	for _, value := range values {
		if normalized := normalizeHardwareString(value); normalized != nil {
			return *normalized
		}
	}
	return ""
}

// parseNvidiaSMIOutput parses the shared nvidia-smi CSV query
// name,memory.total,driver_version used on Linux and Windows.
func parseNvidiaSMIOutput(raw string) []protocol.HardwareGPU {
	var gpus []protocol.HardwareGPU
	for _, line := range strings.Split(strings.TrimSpace(raw), "\n") {
		parts := strings.Split(line, ",")
		if len(parts) < 3 {
			continue
		}
		name := strings.TrimSpace(parts[0])
		if name == "" {
			continue
		}
		var memory *float64
		if value, parseErr := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64); parseErr == nil && !math.IsNaN(value) && !math.IsInf(value, 0) {
			bytes := value * 1024 * 1024
			memory = &bytes
		}
		driver := strings.TrimSpace(parts[2])
		gpus = append(gpus, protocol.HardwareGPU{
			Name:        shared.TruncateBytes(name, 256),
			Vendor:      shared.Ptr("NVIDIA"),
			MemoryBytes: memory,
			Driver:      shared.NilIfEmpty(shared.TruncateBytes(driver, 128)),
		})
	}
	return gpus
}

func normalizeGPUVendor(provider string) *string {
	normalized := normalizeHardwareString(provider)
	if normalized == nil {
		return nil
	}
	lower := strings.ToLower(*normalized)
	words := strings.FieldsFunc(lower, func(char rune) bool {
		return !unicode.IsLetter(char) && !unicode.IsDigit(char)
	})
	hasWord := func(target string) bool {
		for _, word := range words {
			if word == target {
				return true
			}
		}
		return false
	}
	switch {
	case strings.Contains(lower, "nvidia"):
		return shared.Ptr("NVIDIA")
	case strings.Contains(lower, "intel"):
		return shared.Ptr("Intel")
	case strings.Contains(lower, "advanced micro devices"):
		return shared.Ptr("AMD")
	case hasWord("amd"), hasWord("ati"), strings.Contains(lower, "ati technologies"):
		return shared.Ptr("AMD")
	default:
		value := shared.TruncateBytes(*normalized, 128)
		return &value
	}
}

// decodeLittleEndianQword decodes a complete 8-byte little-endian value. Short
// values (such as truncated 32-bit adapter memory sizes) are rejected.
func decodeLittleEndianQword(raw []byte) *uint64 {
	if len(raw) != 8 {
		return nil
	}
	value := binary.LittleEndian.Uint64(raw)
	if value == 0 {
		return nil
	}
	return &value
}

func buildHardwareGPU(name, provider, driver string, memoryBytes *uint64) protocol.HardwareGPU {
	gpu := protocol.HardwareGPU{
		Name:   "",
		Vendor: normalizeGPUVendor(provider),
		Driver: normalizedTruncateOptional(driver, 128),
	}
	if normalized := normalizeHardwareString(name); normalized != nil {
		gpu.Name = shared.TruncateBytes(*normalized, 256)
	}
	if memoryBytes != nil && *memoryBytes > 0 {
		value := float64(*memoryBytes)
		if !math.IsNaN(value) && !math.IsInf(value, 0) {
			gpu.MemoryBytes = &value
		}
	}
	return gpu
}

// parseStorageDeviceDescriptor parses STORAGE_DEVICE_DESCRIPTOR returned by
// IOCTL_STORAGE_QUERY_PROPERTY(StorageDeviceProperty). Serial numbers are
// never extracted.
func parseStorageDeviceDescriptor(raw []byte) (vendor, product string, busType uint32, removable bool, ok bool) {
	if len(raw) < 36 {
		return "", "", 0, false, false
	}
	limit := len(raw)
	if size := int(binary.LittleEndian.Uint32(raw[4:])); size >= 36 && size < limit {
		limit = size
	}
	vendorOffset := int(binary.LittleEndian.Uint32(raw[12:]))
	productOffset := int(binary.LittleEndian.Uint32(raw[16:]))
	removable = raw[10] != 0
	busType = binary.LittleEndian.Uint32(raw[28:])
	readString := func(offset int) string {
		if offset <= 0 || offset >= limit || offset >= len(raw) {
			return ""
		}
		end := offset
		for end < limit && end < len(raw) && raw[end] != 0 {
			end++
		}
		return strings.TrimSpace(string(raw[offset:end]))
	}
	return readString(vendorOffset), readString(productOffset), busType, removable, true
}

func decodeSeekPenaltyDescriptor(raw []byte) *bool {
	if len(raw) < 9 {
		return nil
	}
	value := raw[8] != 0
	return &value
}

// combineStorageModel combines descriptor vendor/product strings into one
// model label, ignoring generic bus vendor prefixes.
func combineStorageModel(vendor, product string) *string {
	vendorValue := firstHardwareText(vendor)
	productValue := firstHardwareText(product)
	if vendorValue == "" {
		return normalizedTruncateOptional(productValue, 256)
	}
	if productValue == "" {
		return normalizedTruncateOptional(vendorValue, 256)
	}
	lowerVendor := strings.ToLower(vendorValue)
	switch lowerVendor {
	case "ata", "scsi", "nvme", "usb", "sata", "sas", "ide", "ahci":
		return normalizedTruncateOptional(productValue, 256)
	}
	if strings.Contains(strings.ToLower(productValue), lowerVendor) {
		return normalizedTruncateOptional(productValue, 256)
	}
	return normalizedTruncateOptional(vendorValue+" "+productValue, 256)
}

type windowsVirtualizationFacts struct {
	SystemManufacturer string
	SystemProductName  string
	SystemVersion      string
	BIOSVendor         string
	BIOSVersion        string
	CPUModel           string
	HyperVGuest        bool
}

func detectWindowsVirtualization(facts windowsVirtualizationFacts) *string {
	joined := strings.ToLower(strings.Join([]string{
		facts.SystemManufacturer,
		facts.SystemProductName,
		facts.SystemVersion,
		facts.BIOSVendor,
		facts.BIOSVersion,
		facts.CPUModel,
	}, " | "))
	contains := func(values ...string) bool {
		for _, value := range values {
			if strings.Contains(joined, value) {
				return true
			}
		}
		return false
	}
	switch {
	case facts.HyperVGuest:
		return shared.Ptr("Hyper-V")
	case contains("microsoft corporation") && contains("virtual machine"):
		return shared.Ptr("Hyper-V")
	case contains("hyper-v"):
		return shared.Ptr("Hyper-V")
	case contains("vmware"):
		return shared.Ptr("VMware")
	case contains("virtualbox", "innotek"):
		return shared.Ptr("VirtualBox")
	case contains("kvm"):
		return shared.Ptr("KVM")
	case contains("qemu"):
		return shared.Ptr("QEMU")
	case contains("xen"):
		return shared.Ptr("Xen")
	case contains("amazon ec2"):
		return shared.Ptr("Amazon EC2")
	case contains("google compute"):
		return shared.Ptr("Google Compute Engine")
	case contains("openstack"):
		return shared.Ptr("OpenStack")
	case contains("parallels"):
		return shared.Ptr("Parallels")
	case contains("bhyve"):
		return shared.Ptr("bhyve")
	default:
		return nil
	}
}

// windowsFirmwareStrings carries raw firmware/registry strings from the
// Windows provider. Normalization happens in collectWindowsHardware.
type windowsFirmwareStrings struct {
	BoardVendor        string
	BoardName          string
	BoardVersion       string
	BIOSVendor         string
	BIOSVersion        string
	BIOSDate           string
	SystemManufacturer string
	SystemProductName  string
	SystemVersion      string
	HyperVGuest        bool
}

type windowsHardwareProvider interface {
	CPUInfo() (model string, physicalCores *int, logicalCores *int)
	TotalMemoryBytes() *int64
	RawSMBIOS() []byte
	Firmware() windowsFirmwareStrings
	GPUs(ctx context.Context) []protocol.HardwareGPU
	StorageDevices() []protocol.StorageDevice
	Temperatures() ([]protocol.TemperatureSample, error)
}

func positiveInt64(value *int64) *int64 {
	if value == nil || *value <= 0 {
		return nil
	}
	copy := *value
	return &copy
}

func collectWindowsHardware(ctx context.Context, provider windowsHardwareProvider) (protocol.HardwareInventory, error) {
	if provider == nil {
		return protocol.HardwareInventory{}, collectorError("Windows hardware provider is unavailable")
	}
	smbios := parseSMBIOS(provider.RawSMBIOS())
	firmware := provider.Firmware()
	cpuModelRaw, physicalCores, logicalCores := provider.CPUInfo()
	cpuModel := normalizedTruncateOptional(cpuModelRaw, 512)
	totalMemory := positiveInt64(provider.TotalMemoryBytes())

	var memoryModules []protocol.MemoryModule
	for _, module := range smbios.MemoryModules {
		if len(memoryModules) >= 64 {
			break
		}
		entry := protocol.MemoryModule{
			SizeBytes: positiveInt64(module.SizeBytes),
			SpeedMhz:  positiveInt64(module.SpeedMhz),
		}
		if module.Type != nil {
			entry.Type = normalizedTruncateOptional(*module.Type, 64)
		}
		if module.Locator != nil {
			entry.Locator = normalizedTruncateOptional(*module.Locator, 128)
		}
		if entry.SizeBytes == nil && entry.Type == nil && entry.SpeedMhz == nil && entry.Locator == nil {
			continue
		}
		memoryModules = append(memoryModules, entry)
	}

	motherboard := &protocol.Motherboard{
		Vendor:  firstHardwareString(256, smbios.BoardManufacturer, firmware.BoardVendor),
		Name:    firstHardwareString(256, smbios.BoardProduct, firmware.BoardName),
		Version: firstHardwareString(256, smbios.BoardVersion, firmware.BoardVersion),
	}
	bios := &protocol.BIOS{
		Vendor:  firstHardwareString(256, smbios.BIOSVendor, firmware.BIOSVendor),
		Version: firstHardwareString(256, smbios.BIOSVersion, firmware.BIOSVersion),
		Date:    firstHardwareString(64, smbios.BIOSDate, firmware.BIOSDate),
	}

	gpus := make([]protocol.HardwareGPU, 0, 2)
	for _, gpu := range provider.GPUs(ctx) {
		if len(gpus) >= 16 {
			break
		}
		name := normalizeHardwareString(gpu.Name)
		if name == nil {
			continue
		}
		entry := protocol.HardwareGPU{Name: shared.TruncateBytes(*name, 256)}
		if gpu.Vendor != nil {
			entry.Vendor = normalizedTruncateOptional(*gpu.Vendor, 256)
		}
		if gpu.Driver != nil {
			entry.Driver = normalizedTruncateOptional(*gpu.Driver, 128)
		}
		if gpu.MemoryBytes != nil {
			value := *gpu.MemoryBytes
			if value > 0 && !math.IsNaN(value) && !math.IsInf(value, 0) {
				entry.MemoryBytes = &value
			}
		}
		gpus = append(gpus, entry)
	}

	storageDevices := make([]protocol.StorageDevice, 0, 4)
	for _, device := range provider.StorageDevices() {
		if len(storageDevices) >= 128 {
			break
		}
		name := normalizeHardwareString(device.Name)
		if name == nil {
			continue
		}
		entry := protocol.StorageDevice{
			Name:         shared.TruncateBytes(*name, 128),
			SmartHealthy: nil,
		}
		if device.Model != nil {
			entry.Model = normalizedTruncateOptional(*device.Model, 256)
		}
		if device.SizeBytes != nil && *device.SizeBytes > 0 {
			value := *device.SizeBytes
			entry.SizeBytes = &value
		}
		if device.Rotational != nil {
			value := *device.Rotational
			entry.Rotational = &value
		}
		storageDevices = append(storageDevices, entry)
	}

	temperatures, _ := provider.Temperatures()
	thermalSensors := make([]string, 0, len(temperatures))
	for _, sample := range temperatures {
		if sample.Label == nil {
			continue
		}
		label := normalizeHardwareString(*sample.Label)
		if label == nil {
			continue
		}
		thermalSensors = append(thermalSensors, shared.TruncateBytes(*label, 128))
		if len(thermalSensors) >= 128 {
			break
		}
	}

	cpuModelText := cleanWindowsText(cpuModelRaw)
	if cpuModel != nil {
		cpuModelText = *cpuModel
	}
	virtualization := detectWindowsVirtualization(windowsVirtualizationFacts{
		SystemManufacturer: firstHardwareText(smbios.SystemManufacturer, firmware.SystemManufacturer),
		SystemProductName:  firstHardwareText(smbios.SystemProductName, firmware.SystemProductName),
		SystemVersion:      firstHardwareText(smbios.SystemVersion, firmware.SystemVersion),
		BIOSVendor:         firstHardwareText(smbios.BIOSVendor, firmware.BIOSVendor),
		BIOSVersion:        firstHardwareText(smbios.BIOSVersion, firmware.BIOSVersion),
		CPUModel:           cpuModelText,
		HyperVGuest:        firmware.HyperVGuest,
	})

	return protocol.HardwareInventory{
		CPUModel:         cpuModel,
		PhysicalCores:    optionalPositivePointer(physicalCores),
		LogicalCores:     optionalPositivePointer(logicalCores),
		TotalMemoryBytes: totalMemory,
		MemoryModules:    memoryModules,
		Motherboard:      motherboard,
		BIOS:             bios,
		GPUs:             gpus,
		StorageDevices:   storageDevices,
		ThermalSensors:   thermalSensors,
		Virtualization:   virtualization,
	}, nil
}

func optionalPositivePointer(value *int) *int {
	if value == nil || *value <= 0 {
		return nil
	}
	copy := *value
	return &copy
}

func truncateOptional(value *string, max int) *string {
	if value == nil {
		return nil
	}
	truncated := shared.TruncateBytes(*value, max)
	return &truncated
}

func optionalPositive(value int) *int {
	if value <= 0 {
		return nil
	}
	return &value
}

func vendorName(vendor string) *string {
	switch vendor {
	case "0x10de":
		return shared.Ptr("NVIDIA")
	case "0x1002", "0x1022":
		return shared.Ptr("AMD")
	case "0x8086":
		return shared.Ptr("Intel")
	default:
		return nil
	}
}

// HardwareSummary returns the compact announcement summary.
func HardwareSummary(hardware protocol.HardwareInventory) protocol.HardwareSummary {
	return protocol.HardwareSummary{
		CPUModel:         hardware.CPUModel,
		PhysicalCores:    hardware.PhysicalCores,
		LogicalCores:     hardware.LogicalCores,
		TotalMemoryBytes: hardware.TotalMemoryBytes,
	}
}
