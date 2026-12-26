package collectors

import (
	"fmt"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

// parseOSRelease parses the simple KEY=value format used by os-release.
func parseOSRelease(raw string) map[string]string {
	result := make(map[string]string)
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		key, value, found := strings.Cut(line, "=")
		if !found || key == "" {
			continue
		}
		if len(value) >= 2 {
			if (value[0] == '"' && value[len(value)-1] == '"') || (value[0] == '\'' && value[len(value)-1] == '\'') {
				value = value[1 : len(value)-1]
			}
		}
		result[key] = value
	}
	return result
}

func normalizedArch() string {
	switch runtime.GOARCH {
	case "amd64":
		return "x86_64"
	case "arm64":
		return "aarch64"
	case "386":
		return "i386"
	default:
		return runtime.GOARCH
	}
}

// Windows system collection logic and pure version formatting live in this
// portable file so they can be unit tested on every host. Native Windows API
// calls live in system_windows.go.

type windowsVersionInfo struct {
	ProductName        string
	EditionID          string
	InstallationType   string
	DisplayVersion     string
	CurrentBuildNumber string
	CurrentVersion     string
	UBR                uint32
	HasUBR             bool
}

type windowsSystemProvider interface {
	Hostname() string
	VersionInfo() windowsVersionInfo
	KernelVersion() (major, minor, build uint32)
	UptimeSeconds() (int64, error)
	Timezone() *string
	ProcessCount() (*int, error)
}

func cleanWindowsText(value string) string {
	value = strings.ReplaceAll(value, "\x00", " ")
	return strings.Join(strings.Fields(value), " ")
}

func windowsBuildNumber(info windowsVersionInfo, kernelBuild uint32) uint32 {
	if kernelBuild > 0 {
		return kernelBuild
	}
	if parsed, err := strconv.ParseUint(strings.TrimSpace(info.CurrentBuildNumber), 10, 32); err == nil {
		return uint32(parsed)
	}
	return 0
}

func windowsFriendlyEdition(editionID string) string {
	switch strings.ToLower(strings.TrimSpace(editionID)) {
	case "core":
		return "Home"
	case "core n", "coren":
		return "Home N"
	case "corecountryspecific":
		return "Home China"
	case "coresinglelanguage":
		return "Home Single Language"
	case "professional":
		return "Pro"
	case "professionaln":
		return "Pro N"
	case "professionaleducation":
		return "Pro Education"
	case "professionaleducationn":
		return "Pro Education N"
	case "professionalworkstation":
		return "Pro for Workstations"
	case "professionalworkstationn":
		return "Pro for Workstations N"
	case "enterprise":
		return "Enterprise"
	case "enterprisen":
		return "Enterprise N"
	case "enterprises":
		return "Enterprise LTSC"
	case "enterprisesn":
		return "Enterprise LTSC N"
	case "education":
		return "Education"
	case "educationn":
		return "Education N"
	case "iotenterprise":
		return "IoT Enterprise"
	case "iotenterprises":
		return "IoT Enterprise LTSC"
	case "serverstandard", "serverstandardcore":
		return "Standard"
	case "serverdatacenter", "serverdatacentercore":
		return "Datacenter"
	case "serverazurestackhcicor":
		return "Azure Stack HCI"
	case "servercloudstorage":
		return "Storage Server"
	default:
		return ""
	}
}

func hasPrefixFold(value, prefix string) bool {
	if len(value) < len(prefix) {
		return false
	}
	return strings.EqualFold(value[:len(prefix)], prefix)
}

func windowsProductHasEdition(product, edition string) bool {
	lowerProduct := strings.ToLower(product)
	lowerEdition := strings.ToLower(edition)
	if lowerEdition != "" && strings.Contains(lowerProduct, lowerEdition) {
		return true
	}
	if strings.Contains(lowerProduct, "server") {
		for _, token := range []string{"standard", "datacenter", "essentials", "azure", "storage", "hyper-v"} {
			if strings.Contains(lowerProduct, token) {
				return true
			}
		}
		return false
	}
	for _, token := range []string{"home", "pro", "professional", "enterprise", "education", "iot", "ltsc", "workstation"} {
		if strings.Contains(lowerProduct, token) {
			return true
		}
	}
	return false
}

// windowsProductName produces a friendly OS name such as "Windows 11 Pro" or
// "Windows Server 2022 Standard". Windows 11 still reports ProductName
// "Windows 10 ..." in the registry, so builds >= 22000 are corrected.
func windowsProductName(info windowsVersionInfo, kernelBuild uint32) string {
	build := windowsBuildNumber(info, kernelBuild)
	product := cleanWindowsText(info.ProductName)
	if product == "" {
		switch {
		case build >= 22000:
			product = "Windows 11"
		case build >= 10240:
			product = "Windows 10"
		default:
			switch {
			case strings.HasPrefix(strings.TrimSpace(info.CurrentVersion), "6.3"):
				product = "Windows 8.1"
			case strings.HasPrefix(strings.TrimSpace(info.CurrentVersion), "6.2"):
				product = "Windows 8"
			case strings.HasPrefix(strings.TrimSpace(info.CurrentVersion), "6.1"):
				product = "Windows 7"
			default:
				product = "Windows"
			}
		}
	}
	if build >= 22000 && hasPrefixFold(product, "windows 10") {
		rest := product[len("Windows 10"):]
		if rest == "" || rest[0] == ' ' || rest[0] == '\t' {
			product = "Windows 11" + rest
		}
	}
	edition := windowsFriendlyEdition(info.EditionID)
	if edition != "" && !windowsProductHasEdition(product, edition) {
		product = product + " " + edition
	}
	return strings.TrimSpace(product)
}

func windowsDistributionVersion(info windowsVersionInfo, kernelBuild uint32) string {
	build := windowsBuildNumber(info, kernelBuild)
	display := cleanWindowsText(info.DisplayVersion)
	buildPart := ""
	if build > 0 {
		buildPart = strconv.FormatUint(uint64(build), 10)
		if info.HasUBR && info.UBR > 0 {
			buildPart += "." + strconv.FormatUint(uint64(info.UBR), 10)
		}
	}
	switch {
	case display != "" && buildPart != "":
		return display + " (" + buildPart + ")"
	case display != "":
		return display
	default:
		return buildPart
	}
}

func windowsKernelVersionString(major, minor, build uint32, ubr uint32, hasUBR bool) string {
	if major == 0 && minor == 0 && build == 0 {
		return ""
	}
	value := fmt.Sprintf("%d.%d.%d", major, minor, build)
	if hasUBR && ubr > 0 {
		value += fmt.Sprintf(".%d", ubr)
	}
	return value
}

func collectWindowsSystem(set *Set, provider windowsSystemProvider) (protocol.SystemInventory, error) {
	if provider == nil {
		return protocol.SystemInventory{}, collectorError("Windows system provider is unavailable")
	}
	versionInfo := provider.VersionInfo()
	kernelMajor, kernelMinor, kernelBuild := provider.KernelVersion()
	build := windowsBuildNumber(versionInfo, kernelBuild)
	hostname := cleanWindowsText(provider.Hostname())
	if hostname == "" {
		hostname = "unknown"
	}
	distribution := windowsProductName(versionInfo, build)
	if distribution == "" {
		distribution = "Windows"
	}
	distributionVersion := windowsDistributionVersion(versionInfo, build)
	if distributionVersion == "" {
		distributionVersion = "unknown"
	}
	kernel := windowsKernelVersionString(kernelMajor, kernelMinor, kernelBuild, versionInfo.UBR, versionInfo.HasUBR)
	if kernel == "" && strings.TrimSpace(versionInfo.CurrentVersion) != "" && build > 0 {
		parts := strings.Split(strings.TrimSpace(versionInfo.CurrentVersion), ".")
		if len(parts) >= 2 {
			major, majorErr := strconv.ParseUint(parts[0], 10, 32)
			minor, minorErr := strconv.ParseUint(parts[1], 10, 32)
			if majorErr == nil && minorErr == nil {
				kernel = windowsKernelVersionString(uint32(major), uint32(minor), build, versionInfo.UBR, versionInfo.HasUBR)
			}
		}
	}
	if kernel == "" {
		kernel = "unknown"
	}
	var bootTime *int64
	if uptime, err := provider.UptimeSeconds(); err == nil {
		if uptime < 0 {
			uptime = 0
		}
		now := time.Now().UnixMilli()
		if set != nil {
			now = set.nowMillis()
		}
		value := now - uptime*1000
		if value < 0 {
			value = 0
		}
		bootTime = &value
	}
	var processCount *int
	if count, err := provider.ProcessCount(); err == nil && count != nil {
		value := *count
		if value < 0 {
			value = 0
		}
		processCount = &value
	}
	var timezone *string
	if value := provider.Timezone(); value != nil {
		cleaned := cleanWindowsText(*value)
		if cleaned != "" {
			truncated := shared.TruncateBytes(cleaned, 128)
			timezone = &truncated
		}
	}
	return protocol.SystemInventory{
		Hostname:            shared.TruncateBytes(hostname, 255),
		Distribution:        shared.TruncateBytes(distribution, 128),
		DistributionVersion: shared.TruncateBytes(distributionVersion, 128),
		Kernel:              shared.TruncateBytes(kernel, 256),
		Arch:                shared.TruncateBytes(normalizedArch(), 64),
		Platform:            protocol.PlatformWindows,
		BootTime:            bootTime,
		Timezone:            timezone,
		ProcessCount:        processCount,
	}, nil
}

func windowsUptimeSecondsFromMillis(milliseconds uint64) int64 {
	seconds := milliseconds / 1000
	if seconds > uint64(maxInt64Value) {
		return maxInt64Value
	}
	return int64(seconds)
}

// windowsBootID formats the kernel boot identifier. Windows' KUSER_SHARED_DATA
// BootId is a boot sequence counter incremented for each boot attempt by the OS
// loader, so it is stable across agent restarts within one boot, independent of
// wall-clock changes and preserved across sleep/hibernate resumes.
func windowsBootID(sequence uint32, fallbackBootTime int64) string {
	if sequence > 0 {
		return fmt.Sprintf("windows-boot-%08x", sequence)
	}
	if fallbackBootTime > 0 {
		return fmt.Sprintf("windows-boot-t%016x", uint64(fallbackBootTime))
	}
	return "unknown-boot"
}
