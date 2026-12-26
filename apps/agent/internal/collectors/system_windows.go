//go:build windows

package collectors

import (
	"encoding/binary"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

// System collects static Windows OS identity, boot time, timezone and process
// count.
func (set *Set) System() (protocol.SystemInventory, error) {
	return collectWindowsSystem(set, windowsNativeSystemProvider{})
}

// ReadUptime returns the system uptime in whole seconds. The root argument is
// kept for platform parity and ignored on Windows because uptime comes from
// GetTickCount64.
func ReadUptime(root string) (int64, error) {
	_ = root
	return windowsNativeSystemProvider{}.UptimeSeconds()
}

// BootID returns the Windows kernel boot identifier. The root argument is kept
// for platform parity and ignored on Windows.
func BootID(root string) string {
	_ = root
	return windowsBootID(readWindowsBootSequence(), readWindowsBootTimeFallback())
}

func (set *Set) BootID() string {
	return BootID(set.Root)
}

var (
	systemKernel32          = windows.NewLazySystemDLL("kernel32.dll")
	systemNtdll             = windows.NewLazySystemDLL("ntdll.dll")
	systemProcGetTickCount  = systemKernel32.NewProc("GetTickCount64")
	systemProcRtlGetVersion = systemNtdll.NewProc("RtlGetVersion")
)

type windowsNativeSystemProvider struct{}

func (windowsNativeSystemProvider) Hostname() string {
	if name, err := os.Hostname(); err == nil && strings.TrimSpace(name) != "" {
		return name
	}
	return os.Getenv("COMPUTERNAME")
}

func (windowsNativeSystemProvider) VersionInfo() windowsVersionInfo {
	const currentVersionKey = `SOFTWARE\Microsoft\Windows NT\CurrentVersion`
	info := windowsVersionInfo{}
	info.ProductName, _ = winRegString(currentVersionKey, "ProductName")
	info.EditionID, _ = winRegString(currentVersionKey, "EditionID")
	info.InstallationType, _ = winRegString(currentVersionKey, "InstallationType")
	info.DisplayVersion, _ = winRegString(currentVersionKey, "DisplayVersion")
	info.CurrentBuildNumber, _ = winRegString(currentVersionKey, "CurrentBuildNumber")
	info.CurrentVersion, _ = winRegString(currentVersionKey, "CurrentVersion")
	if value, ok := winRegUint64(currentVersionKey, "UBR"); ok && value <= 0xFFFFFFFF {
		info.UBR = uint32(value)
		info.HasUBR = true
	}
	return info
}

type windowsOSVersionInfo struct {
	Size         uint32
	MajorVersion uint32
	MinorVersion uint32
	BuildNumber  uint32
	PlatformID   uint32
	CSDVersion   [128]uint16
}

func (windowsNativeSystemProvider) KernelVersion() (major, minor, build uint32) {
	var info windowsOSVersionInfo
	info.Size = uint32(unsafe.Sizeof(info))
	result, _, _ := systemProcRtlGetVersion.Call(uintptr(unsafe.Pointer(&info)))
	if result == 0 && info.BuildNumber > 0 {
		return info.MajorVersion, info.MinorVersion, info.BuildNumber
	}
	const currentVersionKey = `SOFTWARE\Microsoft\Windows NT\CurrentVersion`
	majorValue, majorOK := winRegUint64(currentVersionKey, "CurrentMajorVersionNumber")
	minorValue, minorOK := winRegUint64(currentVersionKey, "CurrentMinorVersionNumber")
	if raw, ok := winRegString(currentVersionKey, "CurrentVersion"); ok && (!majorOK || !minorOK) {
		parts := strings.Split(strings.TrimSpace(raw), ".")
		if len(parts) >= 2 {
			if parsed, err := strconv.ParseUint(parts[0], 10, 32); err == nil {
				majorValue, majorOK = parsed, true
			}
			if parsed, err := strconv.ParseUint(parts[1], 10, 32); err == nil {
				minorValue, minorOK = parsed, true
			}
		}
	}
	var buildValue uint64
	if raw, ok := winRegString(currentVersionKey, "CurrentBuildNumber"); ok {
		if parsed, err := strconv.ParseUint(strings.TrimSpace(raw), 10, 32); err == nil {
			buildValue = parsed
		}
	}
	if majorOK && majorValue <= 0xFFFFFFFF {
		major = uint32(majorValue)
	}
	if minorOK && minorValue <= 0xFFFFFFFF {
		minor = uint32(minorValue)
	}
	if buildValue <= 0xFFFFFFFF {
		build = uint32(buildValue)
	}
	return major, minor, build
}

func (windowsNativeSystemProvider) UptimeSeconds() (int64, error) {
	result, _, _ := systemProcGetTickCount.Call()
	return windowsUptimeSecondsFromMillis(uint64(result)), nil
}

func (windowsNativeSystemProvider) Timezone() *string {
	name := strings.TrimSpace(time.Local.String())
	if name == "" || strings.EqualFold(name, "Local") {
		if tz := strings.TrimSpace(strings.TrimPrefix(os.Getenv("TZ"), ":")); tz != "" && tz != "/etc/localtime" {
			name = tz
		} else if raw, ok := winRegString(`SYSTEM\CurrentControlSet\Control\TimeZoneInformation`, "TimeZoneKeyName"); ok {
			name = strings.TrimSpace(raw)
		}
	}
	if name == "" || strings.EqualFold(name, "Local") {
		return nil
	}
	truncated := shared.TruncateBytes(name, 128)
	return &truncated
}

func (windowsNativeSystemProvider) ProcessCount() (*int, error) {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil, fmt.Errorf("CreateToolhelp32Snapshot failed: %w", err)
	}
	defer windows.CloseHandle(snapshot)
	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := windows.Process32First(snapshot, &entry); err != nil {
		return nil, fmt.Errorf("Process32First failed: %w", err)
	}
	count := 0
	for {
		count++
		if err := windows.Process32Next(snapshot, &entry); err != nil {
			if err == error(windows.ERROR_NO_MORE_FILES) {
				break
			}
			return nil, fmt.Errorf("Process32Next failed: %w", err)
		}
		if count >= 1_000_000 {
			break
		}
	}
	return &count, nil
}

func winRegString(path, name string) (string, bool) {
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, path, registry.QUERY_VALUE)
	if err != nil {
		return "", false
	}
	defer key.Close()
	value, _, err := key.GetStringValue(name)
	if err != nil {
		return "", false
	}
	return value, true
}

func winRegUint64(path, name string) (uint64, bool) {
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, path, registry.QUERY_VALUE)
	if err != nil {
		return 0, false
	}
	defer key.Close()
	value, _, err := key.GetIntegerValue(name)
	if err != nil {
		return 0, false
	}
	return value, true
}

const (
	kuserSharedDataBase      = uintptr(0x7FFE0000)
	kuserNtBuildNumberOffset = 0x260
	kuserBootIDOffset        = 0x2C4
)

func readWindowsUint32At(address uintptr) (uint32, bool) {
	process, err := windows.GetCurrentProcess()
	if err != nil {
		return 0, false
	}
	var buffer [4]byte
	var bytesRead uintptr
	if err := windows.ReadProcessMemory(process, address, &buffer[0], uintptr(len(buffer)), &bytesRead); err != nil || bytesRead != uintptr(len(buffer)) {
		return 0, false
	}
	return binary.LittleEndian.Uint32(buffer[:]), true
}

// readWindowsBootSequence reads KUSER_SHARED_DATA.BootId through
// ReadProcessMemory instead of a raw fixed-address pointer. BootId is a boot
// sequence counter incremented for each boot attempt by the OS loader. It is
// stable within a boot, unaffected by wall-clock changes, preserved across
// sleep and hibernate resumes and changes on a new boot (including hybrid Fast
// Startup boots, which run the loader again).
func readWindowsBootSequence() uint32 {
	build, ok := readWindowsUint32At(kuserSharedDataBase + kuserNtBuildNumberOffset)
	if !ok || build == 0 || build > 1_000_000 {
		return 0
	}
	value, ok := readWindowsUint32At(kuserSharedDataBase + kuserBootIDOffset)
	if !ok {
		return 0
	}
	return value
}

type windowsSystemTimeOfDayInformation struct {
	BootTime      int64
	CurrentTime   int64
	TimeZoneBias  int64
	TimeZoneID    uint32
	Reserved      uint32
	BootTimeBias  int64
	SleepTimeBias int64
}

func readWindowsBootTimeFallback() int64 {
	var info windowsSystemTimeOfDayInformation
	var returned uint32
	status := windows.NtQuerySystemInformation(
		int32(windows.SystemTimeOfDayInformation),
		unsafe.Pointer(&info),
		uint32(unsafe.Sizeof(info)),
		&returned,
	)
	if status != nil {
		return 0
	}
	if info.BootTime <= 0 {
		return 0
	}
	return info.BootTime
}
