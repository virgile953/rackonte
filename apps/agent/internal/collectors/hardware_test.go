package collectors

import (
	"context"
	"encoding/binary"
	"testing"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

func TestNormalizeHardwareString(t *testing.T) {
	placeholders := []string{
		"",
		"   ",
		"To Be Filled By O.E.M.",
		"To Be Filled By O.E.M",
		"Default string",
		"System manufacturer",
		"System Product Name",
		"System version",
		"Base Board",
		"Unknown",
		"N/A",
		"Not Specified",
		"OEM",
	}
	for _, value := range placeholders {
		if got := normalizeHardwareString(value); got != nil {
			t.Fatalf("normalizeHardwareString(%q) = %q, want nil", value, *got)
		}
	}
	if got := normalizeHardwareString("  ASUS   ROG  Strix  "); got == nil || *got != "ASUS ROG Strix" {
		t.Fatalf("real string not normalized: %+v", got)
	}
	if got := normalizeHardwareString("Intel(R) Core(TM) i9-13900K"); got == nil || *got != "Intel(R) Core(TM) i9-13900K" {
		t.Fatalf("cpu model mangled: %+v", got)
	}
}

func TestParseNvidiaSMIOutputShared(t *testing.T) {
	gpus := parseNvidiaSMIOutput("NVIDIA GeForce RTX 4090, 24564, 551.23\nNVIDIA A100, N/A, 550.54\nbad line\n")
	if len(gpus) != 2 {
		t.Fatalf("gpus = %+v", gpus)
	}
	if gpus[0].Name != "NVIDIA GeForce RTX 4090" || gpus[0].Vendor == nil || *gpus[0].Vendor != "NVIDIA" {
		t.Fatalf("first gpu = %+v", gpus[0])
	}
	if gpus[0].MemoryBytes == nil || *gpus[0].MemoryBytes != float64(24564*1024*1024) {
		t.Fatalf("first gpu memory = %+v", gpus[0].MemoryBytes)
	}
	if gpus[0].Driver == nil || *gpus[0].Driver != "551.23" {
		t.Fatalf("first gpu driver = %+v", gpus[0].Driver)
	}
	if gpus[1].MemoryBytes != nil || gpus[1].Driver == nil || *gpus[1].Driver != "550.54" {
		t.Fatalf("second gpu = %+v", gpus[1])
	}
	if len(parseNvidiaSMIOutput("")) != 0 {
		t.Fatal("empty output should have no GPUs")
	}
}

func TestHardwareGPUHelpers(t *testing.T) {
	value := uint64(64 * 1024 * 1024 * 1024)
	raw := make([]byte, 8)
	binary.LittleEndian.PutUint64(raw, value)
	decoded := decodeLittleEndianQword(raw)
	if decoded == nil || *decoded != value {
		t.Fatalf("qword decode = %+v", decoded)
	}
	if decodeLittleEndianQword(raw[:4]) != nil || decodeLittleEndianQword(make([]byte, 8)) != nil {
		t.Fatal("truncated or zero memory values must be nil")
	}

	gpu := buildHardwareGPU("  NVIDIA GeForce RTX 4090 ", "NVIDIA Corporation", "551.23", &value)
	if gpu.Name != "NVIDIA GeForce RTX 4090" || gpu.Vendor == nil || *gpu.Vendor != "NVIDIA" {
		t.Fatalf("gpu = %+v", gpu)
	}
	if gpu.MemoryBytes == nil || *gpu.MemoryBytes != float64(value) {
		t.Fatalf("gpu memory = %+v", gpu.MemoryBytes)
	}
	if gpu.Driver == nil || *gpu.Driver != "551.23" {
		t.Fatalf("gpu driver = %+v", gpu.Driver)
	}
	amd := buildHardwareGPU("Radeon RX 7900 XTX", "Advanced Micro Devices, Inc.", "Default string", nil)
	if amd.Vendor == nil || *amd.Vendor != "AMD" || amd.Driver != nil || amd.MemoryBytes != nil {
		t.Fatalf("amd gpu = %+v", amd)
	}
	if placeholder := buildHardwareGPU("To Be Filled By O.E.M.", "Intel", "", nil); placeholder.Name != "" {
		t.Fatalf("placeholder GPU name should be empty: %+v", placeholder)
	}
	if intel := normalizeGPUVendor("Intel Corporation"); intel == nil || *intel != "Intel" {
		t.Fatalf("intel vendor = %+v", intel)
	}
}

func TestStorageDescriptorAndModelHelpers(t *testing.T) {
	descriptor := make([]byte, 128)
	binary.LittleEndian.PutUint32(descriptor[0:], 2) // Version
	binary.LittleEndian.PutUint32(descriptor[4:], 128)
	descriptor[10] = 1 // RemovableMedia
	binary.LittleEndian.PutUint32(descriptor[12:], 36)
	binary.LittleEndian.PutUint32(descriptor[16:], 44)
	binary.LittleEndian.PutUint32(descriptor[20:], 62) // revision (not extracted)
	binary.LittleEndian.PutUint32(descriptor[24:], 72) // serial (must be ignored)
	binary.LittleEndian.PutUint32(descriptor[28:], 17) // SATA
	copy(descriptor[36:], "Samsung")
	copy(descriptor[44:], "SSD 980 PRO 1TB")
	copy(descriptor[62:], "4B2Q")
	copy(descriptor[72:], "S5GXNX0R")
	vendor, product, busType, removable, ok := parseStorageDeviceDescriptor(descriptor)
	if !ok || vendor != "Samsung" || product != "SSD 980 PRO 1TB" || busType != 17 || !removable {
		t.Fatalf("descriptor parse = %q %q %d %v %v", vendor, product, busType, removable, ok)
	}
	if _, _, _, _, ok := parseStorageDeviceDescriptor(descriptor[:20]); ok {
		t.Fatal("short descriptor must fail")
	}

	cases := []struct {
		vendor, product string
		want            string
	}{
		{"ATA", "Samsung SSD 980 PRO 1TB", "Samsung SSD 980 PRO 1TB"},
		{"", "VBOX HARDDISK", "VBOX HARDDISK"},
		{"VBOX", "HARDDISK", "VBOX HARDDISK"},
		{"Samsung", "Samsung SSD 980 PRO", "Samsung SSD 980 PRO"},
		{"To Be Filled By O.E.M.", "Default string", ""},
	}
	for _, testCase := range cases {
		got := combineStorageModel(testCase.vendor, testCase.product)
		if testCase.want == "" {
			if got != nil {
				t.Fatalf("combineStorageModel(%q,%q) = %q, want nil", testCase.vendor, testCase.product, *got)
			}
			continue
		}
		if got == nil || *got != testCase.want {
			t.Fatalf("combineStorageModel(%q,%q) = %+v, want %q", testCase.vendor, testCase.product, got, testCase.want)
		}
	}
	penalty := make([]byte, 12)
	penalty[8] = 1
	if value := decodeSeekPenaltyDescriptor(penalty); value == nil || !*value {
		t.Fatalf("seek penalty true decode = %+v", value)
	}
	penalty[8] = 0
	if value := decodeSeekPenaltyDescriptor(penalty); value == nil || *value {
		t.Fatalf("seek penalty false decode = %+v", value)
	}
	if decodeSeekPenaltyDescriptor(penalty[:5]) != nil {
		t.Fatal("short seek penalty descriptor must be nil")
	}
}

func TestDetectWindowsVirtualization(t *testing.T) {
	cases := []struct {
		name  string
		facts windowsVirtualizationFacts
		want  string
	}{
		{"physical", windowsVirtualizationFacts{SystemManufacturer: "ASUS", SystemProductName: "ROG STRIX", CPUModel: "AMD Ryzen 9"}, ""},
		{"hyperv firmware", windowsVirtualizationFacts{SystemManufacturer: "Microsoft Corporation", SystemProductName: "Virtual Machine"}, "Hyper-V"},
		{"hyperv guest key", windowsVirtualizationFacts{HyperVGuest: true}, "Hyper-V"},
		{"vmware", windowsVirtualizationFacts{SystemManufacturer: "VMware, Inc.", SystemProductName: "VMware7,1"}, "VMware"},
		{"qemu", windowsVirtualizationFacts{SystemManufacturer: "QEMU", SystemProductName: "Standard PC (Q35 + ICH9, 2009)"}, "QEMU"},
		{"kvm", windowsVirtualizationFacts{CPUModel: "KVM Virtual CPU"}, "KVM"},
		{"virtualbox", windowsVirtualizationFacts{SystemManufacturer: "innotek GmbH", SystemProductName: "VirtualBox"}, "VirtualBox"},
		{"xen", windowsVirtualizationFacts{BIOSVendor: "Xen"}, "Xen"},
		{"ec2", windowsVirtualizationFacts{SystemManufacturer: "Amazon EC2"}, "Amazon EC2"},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			got := detectWindowsVirtualization(testCase.facts)
			if testCase.want == "" {
				if got != nil {
					t.Fatalf("got %q, want nil", *got)
				}
				return
			}
			if got == nil || *got != testCase.want {
				t.Fatalf("got %+v, want %q", got, testCase.want)
			}
		})
	}
}

func smbiosRecord(structureType byte, length int, handle uint16, fill func([]byte), stringsList ...string) []byte {
	formatted := make([]byte, length)
	formatted[0] = structureType
	formatted[1] = byte(length)
	binary.LittleEndian.PutUint16(formatted[2:], handle)
	if fill != nil {
		fill(formatted)
	}
	out := append([]byte{}, formatted...)
	if len(stringsList) == 0 {
		out = append(out, 0, 0)
		return out
	}
	for _, value := range stringsList {
		out = append(out, []byte(value)...)
		out = append(out, 0)
	}
	out = append(out, 0)
	return out
}

func smbiosTable(records ...[]byte) []byte {
	var table []byte
	for _, record := range records {
		table = append(table, record...)
	}
	raw := make([]byte, 8)
	raw[0] = 0
	raw[1] = 3
	raw[2] = 5
	binary.LittleEndian.PutUint32(raw[4:], uint32(len(table)))
	return append(raw, table...)
}

func testSMBIOSFixture() []byte {
	bios := smbiosRecord(0, 0x12, 0, func(formatted []byte) {
		formatted[4] = 1
		formatted[5] = 2
		formatted[8] = 3
	}, "Vendor Inc", "1.2.3", "01/02/2023")
	system := smbiosRecord(1, 0x1B, 1, func(formatted []byte) {
		formatted[4] = 1
		formatted[5] = 2
		formatted[6] = 3
		formatted[7] = 4 // UUID-like/serial fields are ignored
	}, "Acme", "Model X", "1.0", "SERIAL-SECRET")
	board := smbiosRecord(2, 0x0F, 2, func(formatted []byte) {
		formatted[4] = 1
		formatted[5] = 2
		formatted[6] = 3
	}, "To Be Filled By O.E.M.", "B650", "Rev 1")
	module := smbiosRecord(17, 0x28, 3, func(formatted []byte) {
		binary.LittleEndian.PutUint16(formatted[0x0C:], 16384)
		formatted[0x10] = 1
		formatted[0x12] = 0x22 // DDR5
		binary.LittleEndian.PutUint16(formatted[0x15:], 4800)
		binary.LittleEndian.PutUint16(formatted[0x20:], 4400) // configured speed
	}, "DIMM_A1")
	emptySlot := smbiosRecord(17, 0x28, 4, func(formatted []byte) {}, "DIMM_A2")
	extended := smbiosRecord(17, 0x28, 5, func(formatted []byte) {
		binary.LittleEndian.PutUint16(formatted[0x0C:], 0x7FFF)
		formatted[0x10] = 1
		formatted[0x12] = 0x1A // DDR4
		binary.LittleEndian.PutUint32(formatted[0x1C:], 32768)
		binary.LittleEndian.PutUint16(formatted[0x15:], 3200)
	}, "DIMM_B1")
	end := smbiosRecord(127, 4, 0xFFFF, nil)
	return smbiosTable(bios, system, board, module, emptySlot, extended, end)
}

func TestParseSMBIOS(t *testing.T) {
	parsed := parseSMBIOS(testSMBIOSFixture())
	if parsed.BIOSVendor != "Vendor Inc" || parsed.BIOSVersion != "1.2.3" || parsed.BIOSDate != "01/02/2023" {
		t.Fatalf("bios = %+v", parsed)
	}
	if parsed.SystemManufacturer != "Acme" || parsed.SystemProductName != "Model X" || parsed.SystemVersion != "1.0" {
		t.Fatalf("system = %+v", parsed)
	}
	if parsed.BoardManufacturer != "To Be Filled By O.E.M." || parsed.BoardProduct != "B650" || parsed.BoardVersion != "Rev 1" {
		t.Fatalf("board = %+v", parsed)
	}
	if len(parsed.MemoryModules) != 2 {
		t.Fatalf("memory modules = %+v", parsed.MemoryModules)
	}
	first := parsed.MemoryModules[0]
	if first.SizeBytes == nil || *first.SizeBytes != 16*gib {
		t.Fatalf("first module size = %+v", first.SizeBytes)
	}
	if first.Type == nil || *first.Type != "DDR5" || first.SpeedMhz == nil || *first.SpeedMhz != 4400 {
		t.Fatalf("first module = %+v", first)
	}
	if first.Locator == nil || *first.Locator != "DIMM_A1" {
		t.Fatalf("first module locator = %+v", first.Locator)
	}
	second := parsed.MemoryModules[1]
	if second.SizeBytes == nil || *second.SizeBytes != 32*gib {
		t.Fatalf("extended module size = %+v", second.SizeBytes)
	}
	if second.Type == nil || *second.Type != "DDR4" || second.SpeedMhz == nil || *second.SpeedMhz != 3200 {
		t.Fatalf("extended module = %+v", second)
	}
	if parsed2 := parseSMBIOS(nil); len(parsed2.MemoryModules) != 0 || parsed2.BIOSVendor != "" {
		t.Fatalf("nil SMBIOS should return empty facts: %+v", parsed2)
	}
	if parsed2 := parseSMBIOS([]byte{0, 1, 2}); len(parsed2.MemoryModules) != 0 {
		t.Fatalf("short SMBIOS should return empty facts: %+v", parsed2)
	}
	if got := smbiosMemoryTypeName(0x24); got != "HBM3" {
		t.Fatalf("HBM3 type = %q", got)
	}
	if got := smbiosMemoryTypeName(0xFF); got != "" {
		t.Fatalf("unknown memory type = %q", got)
	}
}

type fakeWindowsHardwareProvider struct {
	cpuModel     string
	physical     *int
	logical      *int
	totalMemory  *int64
	smbios       []byte
	firmware     windowsFirmwareStrings
	gpus         []protocol.HardwareGPU
	storage      []protocol.StorageDevice
	temperatures []protocol.TemperatureSample
}

func (provider fakeWindowsHardwareProvider) CPUInfo() (string, *int, *int) {
	return provider.cpuModel, provider.physical, provider.logical
}

func (provider fakeWindowsHardwareProvider) TotalMemoryBytes() *int64 {
	return provider.totalMemory
}

func (provider fakeWindowsHardwareProvider) RawSMBIOS() []byte { return provider.smbios }

func (provider fakeWindowsHardwareProvider) Firmware() windowsFirmwareStrings {
	return provider.firmware
}

func (provider fakeWindowsHardwareProvider) GPUs(context.Context) []protocol.HardwareGPU {
	return provider.gpus
}

func (provider fakeWindowsHardwareProvider) StorageDevices() []protocol.StorageDevice {
	return provider.storage
}

func (provider fakeWindowsHardwareProvider) Temperatures() ([]protocol.TemperatureSample, error) {
	return provider.temperatures, nil
}

func hardwareTestInt(value int) *int           { return &value }
func hardwareTestInt64(value int64) *int64     { return &value }
func hardwareTestFloat(value float64) *float64 { return &value }
func hardwareTestString(value string) *string  { return &value }
func hardwareTestBool(value bool) *bool        { return &value }

func TestCollectWindowsHardwareFromProvider(t *testing.T) {
	totalMemory := int64(64 * gib)
	provider := fakeWindowsHardwareProvider{
		cpuModel:    "  AMD Ryzen 9 7950X 16-Core Processor ",
		physical:    hardwareTestInt(16),
		logical:     hardwareTestInt(32),
		totalMemory: &totalMemory,
		smbios:      testSMBIOSFixture(),
		firmware: windowsFirmwareStrings{
			BoardVendor:        "ASUS",
			BoardName:          "Default string",
			BoardVersion:       "Default string",
			BIOSVendor:         "Fallback BIOS",
			BIOSVersion:        "9.9",
			BIOSDate:           "01/01/2020",
			SystemManufacturer: "Acme",
			SystemProductName:  "Model X",
		},
		gpus: []protocol.HardwareGPU{
			{Name: "  NVIDIA GeForce RTX 4090 ", Vendor: hardwareTestString("NVIDIA"), Driver: hardwareTestString("551.23"), MemoryBytes: hardwareTestFloat(float64(24 * gib))},
			{Name: "To Be Filled By O.E.M.", Driver: hardwareTestString("x")},
			{Name: "AMD Radeon", Vendor: hardwareTestString("AMD"), MemoryBytes: hardwareTestFloat(0)},
		},
		storage: []protocol.StorageDevice{
			{Name: "PhysicalDrive0", Model: hardwareTestString("Samsung SSD 980 PRO"), SizeBytes: hardwareTestInt64(1000 * gib), Rotational: hardwareTestBool(false), SmartHealthy: hardwareTestBool(true)},
			{Name: "To Be Filled By O.E.M.", Model: hardwareTestString("x")},
			{Name: "PhysicalDrive1", Model: hardwareTestString("Default string"), SizeBytes: hardwareTestInt64(-1), Rotational: hardwareTestBool(true), SmartHealthy: hardwareTestBool(true)},
		},
		temperatures: []protocol.TemperatureSample{
			{Sensor: "core", Label: hardwareTestString("Core Temp"), Celsius: 55},
			{Sensor: "placeholder", Label: hardwareTestString("To Be Filled By O.E.M."), Celsius: 30},
			{Sensor: "nolabel", Label: nil, Celsius: 30},
		},
	}
	inventory, err := collectWindowsHardware(context.Background(), provider)
	if err != nil {
		t.Fatal(err)
	}
	if inventory.CPUModel == nil || *inventory.CPUModel != "AMD Ryzen 9 7950X 16-Core Processor" {
		t.Fatalf("cpu model = %+v", inventory.CPUModel)
	}
	if inventory.PhysicalCores == nil || *inventory.PhysicalCores != 16 || inventory.LogicalCores == nil || *inventory.LogicalCores != 32 {
		t.Fatalf("cores = %+v / %+v", inventory.PhysicalCores, inventory.LogicalCores)
	}
	if inventory.TotalMemoryBytes == nil || *inventory.TotalMemoryBytes != totalMemory {
		t.Fatalf("total memory = %+v", inventory.TotalMemoryBytes)
	}
	if len(inventory.MemoryModules) != 2 {
		t.Fatalf("memory modules = %+v", inventory.MemoryModules)
	}
	if inventory.Motherboard == nil || inventory.Motherboard.Vendor == nil || *inventory.Motherboard.Vendor != "ASUS" {
		t.Fatalf("motherboard vendor = %+v", inventory.Motherboard)
	}
	if inventory.Motherboard.Name == nil || *inventory.Motherboard.Name != "B650" || inventory.Motherboard.Version == nil || *inventory.Motherboard.Version != "Rev 1" {
		t.Fatalf("motherboard = %+v", inventory.Motherboard)
	}
	if inventory.BIOS == nil || inventory.BIOS.Vendor == nil || *inventory.BIOS.Vendor != "Vendor Inc" {
		t.Fatalf("bios = %+v", inventory.BIOS)
	}
	if len(inventory.GPUs) != 2 {
		t.Fatalf("gpus = %+v", inventory.GPUs)
	}
	if inventory.GPUs[0].Name != "NVIDIA GeForce RTX 4090" || inventory.GPUs[0].MemoryBytes == nil || *inventory.GPUs[0].MemoryBytes != float64(24*gib) {
		t.Fatalf("first gpu = %+v", inventory.GPUs[0])
	}
	if inventory.GPUs[1].MemoryBytes != nil {
		t.Fatalf("zero gpu memory must be nil: %+v", inventory.GPUs[1])
	}
	if len(inventory.StorageDevices) != 2 {
		t.Fatalf("storage = %+v", inventory.StorageDevices)
	}
	if inventory.StorageDevices[0].SmartHealthy != nil || *inventory.StorageDevices[0].Rotational {
		t.Fatalf("storage health must stay nil and rotational false: %+v", inventory.StorageDevices[0])
	}
	if inventory.StorageDevices[1].Model != nil || inventory.StorageDevices[1].SizeBytes != nil || inventory.StorageDevices[1].Rotational == nil || !*inventory.StorageDevices[1].Rotational {
		t.Fatalf("second storage device = %+v", inventory.StorageDevices[1])
	}
	if len(inventory.ThermalSensors) != 1 || inventory.ThermalSensors[0] != "Core Temp" {
		t.Fatalf("thermal sensors = %+v", inventory.ThermalSensors)
	}
	if inventory.Virtualization != nil {
		t.Fatalf("physical host detected as virtualized: %+v", inventory.Virtualization)
	}
	if inventory.GPUs == nil || inventory.StorageDevices == nil || inventory.ThermalSensors == nil {
		t.Fatalf("arrays must be non-nil: %+v", inventory)
	}
	summary := HardwareSummary(inventory)
	if summary.CPUModel == nil || *summary.CPUModel != "AMD Ryzen 9 7950X 16-Core Processor" || summary.LogicalCores == nil || *summary.LogicalCores != 32 {
		t.Fatalf("summary = %+v", summary)
	}

	hyperV := provider
	hyperV.smbios = nil
	hyperV.firmware.SystemManufacturer = "Microsoft Corporation"
	hyperV.firmware.SystemProductName = "Virtual Machine"
	hyperV.gpus = nil
	hyperV.storage = nil
	hyperV.temperatures = nil
	hyperV.totalMemory = nil
	hyperVProvider, err := collectWindowsHardware(context.Background(), hyperV)
	if err != nil {
		t.Fatal(err)
	}
	if hyperVProvider.Virtualization == nil || *hyperVProvider.Virtualization != "Hyper-V" {
		t.Fatalf("virtualization = %+v", hyperVProvider.Virtualization)
	}
	if hyperVProvider.GPUs == nil || hyperVProvider.StorageDevices == nil || hyperVProvider.ThermalSensors == nil {
		t.Fatalf("empty arrays must be non-nil: %+v", hyperVProvider)
	}
	if hyperVProvider.Motherboard.Vendor == nil || *hyperVProvider.Motherboard.Vendor != "ASUS" {
		t.Fatalf("firmware fallback board vendor = %+v", hyperVProvider.Motherboard)
	}
	if hyperVProvider.TotalMemoryBytes != nil {
		t.Fatalf("missing memory must stay nil: %+v", hyperVProvider.TotalMemoryBytes)
	}
	if _, err := collectWindowsHardware(context.Background(), nil); err == nil {
		t.Fatal("nil provider must be an error")
	}
}
