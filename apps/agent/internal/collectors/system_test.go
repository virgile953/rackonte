package collectors

import (
	"testing"
	"time"
)

func TestParseOSRelease(t *testing.T) {
	release := parseOSRelease(`NAME="Debian GNU/Linux"
VERSION_ID="12"
VERSION="12 (bookworm)"
# comment
EMPTY=
`)
	if release["NAME"] != "Debian GNU/Linux" || release["VERSION_ID"] != "12" {
		t.Fatalf("release parse wrong: %+v", release)
	}
	if release["VERSION"] != "12 (bookworm)" {
		t.Fatalf("VERSION parse wrong: %+v", release)
	}
}

type fakeWindowsSystemProvider struct {
	hostname     string
	version      windowsVersionInfo
	major        uint32
	minor        uint32
	build        uint32
	uptime       int64
	uptimeErr    error
	timezone     *string
	processCount *int
	processErr   error
}

func (provider fakeWindowsSystemProvider) Hostname() string { return provider.hostname }

func (provider fakeWindowsSystemProvider) VersionInfo() windowsVersionInfo { return provider.version }

func (provider fakeWindowsSystemProvider) KernelVersion() (uint32, uint32, uint32) {
	return provider.major, provider.minor, provider.build
}

func (provider fakeWindowsSystemProvider) UptimeSeconds() (int64, error) {
	return provider.uptime, provider.uptimeErr
}

func (provider fakeWindowsSystemProvider) Timezone() *string { return provider.timezone }

func (provider fakeWindowsSystemProvider) ProcessCount() (*int, error) {
	return provider.processCount, provider.processErr
}

func TestCollectWindowsSystemWindows11AndServerNames(t *testing.T) {
	now := time.UnixMilli(1_700_000_000_000)
	set := &Set{Now: func() time.Time { return now }}
	timezone := "Europe/Paris"
	count := 142
	provider := fakeWindowsSystemProvider{
		hostname: "WIN-NODE-01",
		version: windowsVersionInfo{
			ProductName:        "Windows 10 Pro", // Windows 11 registry still reports Windows 10
			EditionID:          "Professional",
			InstallationType:   "Client",
			DisplayVersion:     "23H2",
			CurrentBuildNumber: "22631",
			CurrentVersion:     "6.3",
			UBR:                4460,
			HasUBR:             true,
		},
		major:        10,
		minor:        0,
		build:        22631,
		uptime:       7200,
		timezone:     &timezone,
		processCount: &count,
	}
	system, err := collectWindowsSystem(set, provider)
	if err != nil {
		t.Fatal(err)
	}
	if system.Hostname != "WIN-NODE-01" {
		t.Fatalf("hostname = %q", system.Hostname)
	}
	if system.Distribution != "Windows 11 Pro" {
		t.Fatalf("distribution = %q, want Windows 11 Pro", system.Distribution)
	}
	if system.DistributionVersion != "23H2 (22631.4460)" {
		t.Fatalf("distribution version = %q", system.DistributionVersion)
	}
	if system.Kernel != "10.0.22631.4460" {
		t.Fatalf("kernel = %q", system.Kernel)
	}
	if system.Platform != "windows" {
		t.Fatalf("platform = %q", system.Platform)
	}
	if system.Arch == "" {
		t.Fatal("arch must be normalized")
	}
	if system.BootTime == nil || *system.BootTime != now.UnixMilli()-7200*1000 {
		t.Fatalf("boot time = %+v", system.BootTime)
	}
	if system.Timezone == nil || *system.Timezone != "Europe/Paris" {
		t.Fatalf("timezone = %+v", system.Timezone)
	}
	if system.ProcessCount == nil || *system.ProcessCount != 142 {
		t.Fatalf("process count = %+v", system.ProcessCount)
	}

	serverProvider := provider
	serverProvider.version = windowsVersionInfo{
		ProductName:        "Windows Server 2022 Standard",
		EditionID:          "ServerStandard",
		InstallationType:   "Server",
		DisplayVersion:     "21H2",
		CurrentBuildNumber: "20348",
		CurrentVersion:     "10.0",
	}
	serverProvider.major, serverProvider.minor, serverProvider.build = 10, 0, 20348
	server, err := collectWindowsSystem(set, serverProvider)
	if err != nil {
		t.Fatal(err)
	}
	if server.Distribution != "Windows Server 2022 Standard" {
		t.Fatalf("server distribution = %q", server.Distribution)
	}
	if server.DistributionVersion != "21H2 (20348)" {
		t.Fatalf("server version = %q", server.DistributionVersion)
	}
	if server.Kernel != "10.0.20348" {
		t.Fatalf("server kernel = %q", server.Kernel)
	}
}

func TestWindowsProductNameFormatting(t *testing.T) {
	cases := []struct {
		name  string
		info  windowsVersionInfo
		build uint32
		want  string
	}{
		{
			name:  "windows 11 correction",
			info:  windowsVersionInfo{ProductName: "Windows 10 Pro", EditionID: "Professional"},
			build: 22631,
			want:  "Windows 11 Pro",
		},
		{
			name:  "windows 10 stays windows 10",
			info:  windowsVersionInfo{ProductName: "Windows 10 Enterprise LTSC 2021", EditionID: "EnterpriseS"},
			build: 19044,
			want:  "Windows 10 Enterprise LTSC 2021",
		},
		{
			name:  "server missing edition gets appended",
			info:  windowsVersionInfo{ProductName: "Windows Server 2022", EditionID: "ServerDatacenter"},
			build: 20348,
			want:  "Windows Server 2022 Datacenter",
		},
		{
			name:  "server edition already present",
			info:  windowsVersionInfo{ProductName: "Windows Server 2022 Standard", EditionID: "ServerStandard"},
			build: 20348,
			want:  "Windows Server 2022 Standard",
		},
		{
			name:  "fallback with empty product name",
			info:  windowsVersionInfo{EditionID: "Core"},
			build: 26100,
			want:  "Windows 11 Home",
		},
		{
			name:  "registry build fallback",
			info:  windowsVersionInfo{ProductName: "Windows 10 Professional", EditionID: "Professional", CurrentBuildNumber: "22631"},
			build: 0,
			want:  "Windows 11 Professional",
		},
		{
			name:  "old windows version",
			info:  windowsVersionInfo{ProductName: "Windows Server 2012 R2 Standard", EditionID: "ServerStandard", CurrentVersion: "6.3"},
			build: 9600,
			want:  "Windows Server 2012 R2 Standard",
		},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			if got := windowsProductName(testCase.info, testCase.build); got != testCase.want {
				t.Fatalf("windowsProductName = %q, want %q", got, testCase.want)
			}
		})
	}
}

func TestWindowsDistributionAndKernelVersions(t *testing.T) {
	info := windowsVersionInfo{DisplayVersion: "24H2", CurrentBuildNumber: "26100", UBR: 1234, HasUBR: true}
	if got := windowsDistributionVersion(info, 26100); got != "24H2 (26100.1234)" {
		t.Fatalf("version = %q", got)
	}
	if got := windowsDistributionVersion(windowsVersionInfo{CurrentBuildNumber: "26100"}, 0); got != "26100" {
		t.Fatalf("build-only version = %q", got)
	}
	if got := windowsDistributionVersion(windowsVersionInfo{DisplayVersion: "23H2"}, 0); got != "23H2" {
		t.Fatalf("display-only version = %q", got)
	}
	if got := windowsKernelVersionString(10, 0, 26100, 1234, true); got != "10.0.26100.1234" {
		t.Fatalf("kernel version = %q", got)
	}
	if got := windowsKernelVersionString(10, 0, 26100, 0, false); got != "10.0.26100" {
		t.Fatalf("kernel version without UBR = %q", got)
	}
	if got := windowsKernelVersionString(0, 0, 0, 0, false); got != "" {
		t.Fatalf("empty kernel version = %q", got)
	}
}

func TestCollectWindowsSystemHandlesMissingFactsSafely(t *testing.T) {
	set := &Set{Now: func() time.Time { return time.UnixMilli(1000) }}
	timezone := "  Zone  "
	negative := -5
	provider := fakeWindowsSystemProvider{
		hostname: "  ",
		version: windowsVersionInfo{
			ProductName: "Windows Server 2022",
			EditionID:   "ServerStandard",
		},
		uptime:       10, // boot time would be negative before clamp
		timezone:     &timezone,
		processCount: &negative,
	}
	system, err := collectWindowsSystem(set, provider)
	if err != nil {
		t.Fatal(err)
	}
	if system.Hostname != "unknown" {
		t.Fatalf("empty hostname should fall back: %q", system.Hostname)
	}
	if system.Distribution != "Windows Server 2022 Standard" {
		t.Fatalf("distribution = %q", system.Distribution)
	}
	if system.BootTime == nil || *system.BootTime != 0 {
		t.Fatalf("negative boot time should clamp to zero: %+v", system.BootTime)
	}
	if system.Timezone == nil || *system.Timezone != "Zone" {
		t.Fatalf("timezone should be trimmed: %+v", system.Timezone)
	}
	if system.ProcessCount == nil || *system.ProcessCount != 0 {
		t.Fatalf("process count should clamp: %+v", system.ProcessCount)
	}

	failing := fakeWindowsSystemProvider{
		hostname:   "host",
		uptimeErr:  collectorError("tick unavailable"),
		processErr: collectorError("snapshot unavailable"),
	}
	system, err = collectWindowsSystem(set, failing)
	if err != nil {
		t.Fatal(err)
	}
	if system.BootTime != nil || system.ProcessCount != nil {
		t.Fatalf("unavailable boot facts must stay nil: %+v", system)
	}
	if system.Distribution != "Windows" {
		t.Fatalf("fallback distribution = %q", system.Distribution)
	}
	if system.Kernel != "unknown" || system.DistributionVersion != "unknown" {
		t.Fatalf("fallback versions wrong: %+v", system)
	}
	if _, err := collectWindowsSystem(set, nil); err == nil {
		t.Fatal("nil provider must be an error")
	}
}

func TestWindowsBootIDAndUptimeHelpers(t *testing.T) {
	if got := windowsBootID(1, 0); got != "windows-boot-00000001" {
		t.Fatalf("boot id = %q", got)
	}
	if got := windowsBootID(0, 0x1234abcd); got != "windows-boot-t000000001234abcd" {
		t.Fatalf("fallback boot id = %q", got)
	}
	if got := windowsBootID(0, 0); got != "unknown-boot" {
		t.Fatalf("unknown boot id = %q", got)
	}
	if windowsUptimeSecondsFromMillis(0) != 0 || windowsUptimeSecondsFromMillis(999) != 0 {
		t.Fatal("sub-second uptime should truncate to zero")
	}
	if got := windowsUptimeSecondsFromMillis(3_600_500); got != 3600 {
		t.Fatalf("uptime seconds = %d", got)
	}
	if got := windowsUptimeSecondsFromMillis(^uint64(0)); got != int64(^uint64(0)/1000) {
		t.Fatalf("max uptime millis should truncate: %d", got)
	}
}

func TestCollectWindowsSystemUsesRegistryBuildWhenKernelBuildUnavailable(t *testing.T) {
	now := time.UnixMilli(1_700_000_000_000)
	set := &Set{Now: func() time.Time { return now }}
	provider := fakeWindowsSystemProvider{
		hostname: "WIN-BUILD-01",
		version: windowsVersionInfo{
			ProductName:        "Windows 10 Pro",
			CurrentBuildNumber: "26100",
			CurrentVersion:     "10.0",
			UBR:                9457,
			HasUBR:             true,
		},
		major: 10,
		minor: 0,
		build: 0,
	}
	system, err := collectWindowsSystem(set, provider)
	if err != nil {
		t.Fatal(err)
	}
	if system.Kernel != "10.0.26100.9457" {
		t.Fatalf("kernel = %q, want 10.0.26100.9457", system.Kernel)
	}
	if system.Distribution != "Windows 11 Pro" {
		t.Fatalf("distribution = %q, want Windows 11 Pro", system.Distribution)
	}
}
