//go:build windows

package collectors

import (
	"context"
	"encoding/binary"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

// Hardware collects the static Windows hardware inventory from native APIs,
// SMBIOS, the registry and an optional cached nvidia-smi query. The runtime
// invokes this collector at a low frequency.
func (set *Set) Hardware(ctx context.Context) (protocol.HardwareInventory, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return protocol.HardwareInventory{}, err
	}
	inventory, err := collectWindowsHardware(ctx, windowsNativeHardwareProvider{set: set, ctx: ctx})
	if err != nil {
		return inventory, err
	}
	if err := ctx.Err(); err != nil {
		return protocol.HardwareInventory{}, err
	}
	return inventory, nil
}

type windowsNativeHardwareProvider struct {
	set *Set
	ctx context.Context
}

func (windowsNativeHardwareProvider) CPUInfo() (string, *int, *int) {
	identity := readWindowsCPUIdentity()
	model := ""
	if identity.Model != nil {
		model = *identity.Model
	}
	var physical *int
	if identity.PhysicalCores != nil && *identity.PhysicalCores > 0 {
		value := *identity.PhysicalCores
		physical = &value
	}
	var logical *int
	if identity.LogicalCores > 0 {
		value := identity.LogicalCores
		logical = &value
	}
	return model, physical, logical
}

func (windowsNativeHardwareProvider) TotalMemoryBytes() *int64 {
	status, err := readWindowsGlobalMemoryStatus()
	if err != nil || status.TotalPhys == 0 {
		return nil
	}
	value := clampUint64ToInt64(status.TotalPhys)
	if value <= 0 {
		return nil
	}
	return &value
}

func (windowsNativeHardwareProvider) RawSMBIOS() []byte {
	return readWindowsSMBIOS()
}

func (windowsNativeHardwareProvider) Firmware() windowsFirmwareStrings {
	const biosKey = `HARDWARE\DESCRIPTION\System\BIOS`
	result := windowsFirmwareStrings{}
	result.BoardVendor, _ = winRegString(biosKey, "BaseBoardManufacturer")
	result.BoardName, _ = winRegString(biosKey, "BaseBoardProduct")
	result.BoardVersion, _ = winRegString(biosKey, "BaseBoardVersion")
	result.BIOSVendor, _ = winRegString(biosKey, "BIOSVendor")
	result.BIOSVersion, _ = winRegString(biosKey, "BIOSVersion")
	result.BIOSDate, _ = winRegString(biosKey, "BIOSReleaseDate")
	result.SystemManufacturer, _ = winRegString(biosKey, "SystemManufacturer")
	result.SystemProductName, _ = winRegString(biosKey, "SystemProductName")
	result.SystemVersion, _ = winRegString(biosKey, "SystemVersion")
	if key, err := registry.OpenKey(registry.LOCAL_MACHINE, `SOFTWARE\Microsoft\Virtual Machine\Guest\Parameters`, registry.QUERY_VALUE); err == nil {
		key.Close()
		result.HyperVGuest = true
	}
	return result
}

func (windowsNativeHardwareProvider) GPUs(ctx context.Context) []protocol.HardwareGPU {
	return windowsGPUInventory(ctx)
}

func (windowsNativeHardwareProvider) StorageDevices() []protocol.StorageDevice {
	return windowsStorageDevices()
}

func (provider windowsNativeHardwareProvider) Temperatures() ([]protocol.TemperatureSample, error) {
	if provider.set == nil {
		return []protocol.TemperatureSample{}, nil
	}
	ctx := provider.ctx
	if ctx == nil {
		ctx = context.Background()
	}
	samples, err := provider.set.TemperaturesContext(ctx)
	if samples == nil {
		samples = []protocol.TemperatureSample{}
	}
	return samples, err
}

var (
	hardwareKernel32                   = windows.NewLazySystemDLL("kernel32.dll")
	hardwareProcGetSystemFirmwareTable = hardwareKernel32.NewProc("GetSystemFirmwareTable")
)

const firmwareProviderRSMB = 0x52534D42 // 'RSMB'

func readWindowsSMBIOS() []byte {
	result, _, _ := hardwareProcGetSystemFirmwareTable.Call(uintptr(firmwareProviderRSMB), 0, 0, 0)
	size := int(result)
	if size <= 8 || size > 16<<20 {
		return nil
	}
	buffer := make([]byte, size)
	result, _, _ = hardwareProcGetSystemFirmwareTable.Call(
		uintptr(firmwareProviderRSMB),
		0,
		uintptr(unsafe.Pointer(&buffer[0])),
		uintptr(size),
	)
	written := int(result)
	if written <= 8 || written > size {
		return nil
	}
	return buffer[:written]
}

const windowsDisplayClassKey = `SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}`

func windowsGPUInventory(ctx context.Context) []protocol.HardwareGPU {
	gpus := make([]protocol.HardwareGPU, 0, 2)
	if classKey, err := registry.OpenKey(registry.LOCAL_MACHINE, windowsDisplayClassKey, registry.ENUMERATE_SUB_KEYS|registry.QUERY_VALUE); err == nil {
		names, _ := classKey.ReadSubKeyNames(0)
		classKey.Close()
		sort.Strings(names)
		for _, name := range names {
			if !isDisplayInstanceSubkey(name) {
				continue
			}
			subkey, openErr := registry.OpenKey(registry.LOCAL_MACHINE, windowsDisplayClassKey+`\`+name, registry.QUERY_VALUE)
			if openErr != nil {
				continue
			}
			description, _, _ := subkey.GetStringValue("DriverDesc")
			provider, _, _ := subkey.GetStringValue("ProviderName")
			driver, _, _ := subkey.GetStringValue("DriverVersion")
			memory, hasMemory := readRegistryGPUQwordMemory(subkey)
			subkey.Close()
			if normalizeHardwareString(description) == nil {
				continue
			}
			var memoryPointer *uint64
			if hasMemory && memory > 0 {
				value := memory
				memoryPointer = &value
			}
			gpu := buildHardwareGPU(description, provider, driver, memoryPointer)
			if gpu.Name == "" {
				continue
			}
			gpus = append(gpus, gpu)
			if len(gpus) >= 16 {
				break
			}
		}
	}
	if len(gpus) == 0 {
		if output, err := queryWindowsNvidiaSMI(ctx); err == nil {
			gpus = append(gpus, parseNvidiaSMIOutput(string(output))...)
		}
	}
	if gpus == nil {
		gpus = []protocol.HardwareGPU{}
	}
	if len(gpus) > 16 {
		gpus = gpus[:16]
	}
	return gpus
}

func isDisplayInstanceSubkey(name string) bool {
	if len(name) != 4 {
		return false
	}
	for _, char := range name {
		if char < '0' || char > '9' {
			return false
		}
	}
	return true
}

// readRegistryGPUQwordMemory reads the 64-bit HardwareInformation.qwMemorySize
// value. Four-byte values (HardwareInformation.MemorySize / AdapterRAM) are
// intentionally ignored because they truncate adapters with more than 4 GiB.
func readRegistryGPUQwordMemory(key registry.Key) (uint64, bool) {
	var buffer [16]byte
	length, valueType, err := key.GetValue("HardwareInformation.qwMemorySize", buffer[:])
	if err != nil || length < 8 || length > len(buffer) {
		return 0, false
	}
	switch valueType {
	case registry.QWORD:
		if length != 8 {
			return 0, false
		}
		value := decodeLittleEndianQword(buffer[:8])
		if value == nil {
			return 0, false
		}
		return *value, true
	case registry.BINARY:
		value := decodeLittleEndianQword(buffer[:8])
		if value == nil {
			return 0, false
		}
		return *value, true
	default:
		return 0, false
	}
}

func queryWindowsNvidiaSMI(ctx context.Context) ([]byte, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	candidates := make([]string, 0, 4)
	if found, err := exec.LookPath("nvidia-smi.exe"); err == nil {
		candidates = append(candidates, found)
	}
	if found, err := exec.LookPath("nvidia-smi"); err == nil {
		candidates = append(candidates, found)
	}
	systemRoot := os.Getenv("SystemRoot")
	if systemRoot == "" {
		systemRoot = `C:\Windows`
	}
	candidates = append(candidates,
		filepath.Join(systemRoot, "System32", "nvidia-smi.exe"),
		`C:\Program Files\NVIDIA Corporation\NVSMI\nvidia-smi.exe`,
	)
	seen := make(map[string]bool, len(candidates))
	for _, candidate := range candidates {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if candidate == "" {
			continue
		}
		key := strings.ToLower(candidate)
		if seen[key] {
			continue
		}
		seen[key] = true
		info, statErr := os.Stat(candidate)
		if statErr != nil || !info.Mode().IsRegular() || verifyDiscoveredExecutable(candidate) != nil {
			continue
		}
		output, runErr := runHiddenWindowsCommand(
			ctx,
			3*time.Second,
			candidate,
			"--query-gpu=name,memory.total,driver_version",
			"--format=csv,noheader,nounits",
		)
		if runErr == nil {
			return output, nil
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
	}
	return nil, collectorError("nvidia-smi.exe is not available")
}

func runHiddenWindowsCommand(ctx context.Context, timeout time.Duration, executable string, args ...string) ([]byte, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	commandCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	command := exec.CommandContext(commandCtx, executable, args...)
	command.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
	return command.Output()
}

var hardwareDiskInterfaceGUID = windows.GUID{
	Data1: 0x53f56307,
	Data2: 0xb6bf,
	Data3: 0x11d0,
	Data4: [8]byte{0x94, 0xf2, 0x00, 0xa0, 0xc9, 0x1e, 0xfb, 0x8b},
}

const (
	hardwareIoctlStorageQueryProperty    = 0x002D1400
	hardwareIoctlStorageGetDeviceNumber  = 0x002D1080
	hardwareIoctlDiskGetLengthInfo       = 0x0007405C
	hardwareStoragePropertyDevice        = 0
	hardwareStoragePropertySeekPenalty   = 7
	hardwareStoragePropertyStandardQuery = 0
	// BusTypeNvme is 17; 16 is BusTypeSpaces.
	hardwareStorageBusTypeNVMe = 17
)

func windowsStorageDevices() []protocol.StorageDevice {
	devices := make([]protocol.StorageDevice, 0, 4)
	interfaces, err := windows.CM_Get_Device_Interface_List(
		"",
		&hardwareDiskInterfaceGUID,
		windows.CM_GET_DEVICE_INTERFACE_LIST_PRESENT,
	)
	if err == nil {
		sort.Strings(interfaces)
		seen := make(map[string]bool, len(interfaces))
		for index, path := range interfaces {
			if len(devices) >= 128 {
				break
			}
			device, ok := readWindowsStorageInterface(path, index)
			if !ok || seen[device.Name] {
				continue
			}
			seen[device.Name] = true
			devices = append(devices, device)
		}
	}
	if len(devices) == 0 {
		devices = append(devices, windowsStorageFromRegistry()...)
		if len(devices) > 128 {
			devices = devices[:128]
		}
	}
	if devices == nil {
		devices = []protocol.StorageDevice{}
	}
	return devices
}

func readWindowsStorageInterface(path string, index int) (protocol.StorageDevice, bool) {
	pathPointer, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return protocol.StorageDevice{}, false
	}
	shareMode := uint32(windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE | windows.FILE_SHARE_DELETE)
	handle, openErr := windows.CreateFile(pathPointer, 0, shareMode, nil, windows.OPEN_EXISTING, 0, 0)
	if openErr != nil {
		return protocol.StorageDevice{}, false
	}
	defer windows.CloseHandle(handle)

	name := fmt.Sprintf("disk%d", index+1)
	var returned uint32
	var deviceNumber [12]byte
	if windows.DeviceIoControl(handle, hardwareIoctlStorageGetDeviceNumber, nil, 0, &deviceNumber[0], uint32(len(deviceNumber)), &returned, nil) == nil && returned >= 12 {
		number := binary.LittleEndian.Uint32(deviceNumber[4:])
		name = fmt.Sprintf("PhysicalDrive%d", number)
	}

	var query [12]byte
	binary.LittleEndian.PutUint32(query[0:4], hardwareStoragePropertyDevice)
	binary.LittleEndian.PutUint32(query[4:8], hardwareStoragePropertyStandardQuery)
	descriptor := make([]byte, 4096)
	var model *string
	var busType uint32
	if windows.DeviceIoControl(handle, hardwareIoctlStorageQueryProperty, &query[0], uint32(len(query)), &descriptor[0], uint32(len(descriptor)), &returned, nil) == nil && returned > 0 && int(returned) <= len(descriptor) {
		vendor, product, bus, _, ok := parseStorageDeviceDescriptor(descriptor[:returned])
		if ok {
			busType = bus
			model = combineStorageModel(vendor, product)
		}
	}

	var rotational *bool
	binary.LittleEndian.PutUint32(query[0:4], hardwareStoragePropertySeekPenalty)
	binary.LittleEndian.PutUint32(query[4:8], hardwareStoragePropertyStandardQuery)
	var seekPenalty [12]byte
	if windows.DeviceIoControl(handle, hardwareIoctlStorageQueryProperty, &query[0], uint32(len(query)), &seekPenalty[0], uint32(len(seekPenalty)), &returned, nil) == nil && returned >= 9 {
		rotational = decodeSeekPenaltyDescriptor(seekPenalty[:returned])
	}
	if rotational == nil && busType == hardwareStorageBusTypeNVMe {
		value := false
		rotational = &value
	}

	var sizeBytes *int64
	if readHandle, readErr := windows.CreateFile(pathPointer, windows.GENERIC_READ, shareMode, nil, windows.OPEN_EXISTING, 0, 0); readErr == nil {
		var lengthBuffer [8]byte
		var lengthReturned uint32
		if windows.DeviceIoControl(readHandle, hardwareIoctlDiskGetLengthInfo, nil, 0, &lengthBuffer[0], uint32(len(lengthBuffer)), &lengthReturned, nil) == nil && lengthReturned >= 8 {
			length := int64(binary.LittleEndian.Uint64(lengthBuffer[:]))
			if length > 0 {
				sizeBytes = &length
			}
		}
		windows.CloseHandle(readHandle)
	}

	return protocol.StorageDevice{
		Name:         shared.TruncateBytes(name, 128),
		Model:        model,
		SizeBytes:    sizeBytes,
		Rotational:   rotational,
		SmartHealthy: nil,
	}, true
}

// windowsStorageFromRegistry is a last-resort inventory fallback for accounts
// that cannot open disk device interfaces. Capacity and media type stay nil
// rather than being invented.
func windowsStorageFromRegistry() []protocol.StorageDevice {
	devices := make([]protocol.StorageDevice, 0, 4)
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Services\disk\Enum`, registry.QUERY_VALUE)
	if err != nil {
		return devices
	}
	defer key.Close()
	count := 32
	if value, _, countErr := key.GetIntegerValue("Count"); countErr == nil && value > 0 && value <= 128 {
		count = int(value)
	}
	for index := 0; index < count && len(devices) < 128; index++ {
		instance, _, valueErr := key.GetStringValue(strconv.Itoa(index))
		if valueErr != nil || strings.TrimSpace(instance) == "" {
			continue
		}
		var model *string
		if deviceKey, openErr := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Enum\`+instance, registry.QUERY_VALUE); openErr == nil {
			if friendly, _, friendlyErr := deviceKey.GetStringValue("FriendlyName"); friendlyErr == nil {
				model = normalizedTruncateOptional(friendly, 256)
			}
			if model == nil {
				if description, _, descriptionErr := deviceKey.GetStringValue("DeviceDesc"); descriptionErr == nil && !strings.HasPrefix(strings.TrimSpace(description), "@") {
					model = normalizedTruncateOptional(description, 256)
				}
			}
			deviceKey.Close()
		}
		devices = append(devices, protocol.StorageDevice{
			Name:         shared.TruncateBytes(fmt.Sprintf("PhysicalDrive%d", index), 128),
			Model:        model,
			SmartHealthy: nil,
		})
	}
	return devices
}
