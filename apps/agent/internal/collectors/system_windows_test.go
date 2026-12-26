//go:build windows

package collectors

import (
	"strings"
	"testing"
	"time"
)

func TestWindowsNativeSystemCollector(t *testing.T) {
	set := &Set{Now: time.Now}
	system, err := set.System()
	if err != nil {
		t.Fatal(err)
	}
	if system.Platform != "windows" {
		t.Fatalf("platform = %q", system.Platform)
	}
	if system.Hostname == "" || system.Distribution == "" || system.Kernel == "" || system.Arch == "" {
		t.Fatalf("system identity incomplete: %+v", system)
	}
	if !strings.Contains(system.Distribution, "Windows") {
		t.Fatalf("distribution = %q", system.Distribution)
	}
	if system.BootTime == nil || *system.BootTime <= 0 {
		t.Fatalf("boot time = %+v", system.BootTime)
	}
	if system.ProcessCount == nil || *system.ProcessCount <= 0 {
		t.Fatalf("process count = %+v", system.ProcessCount)
	}
	if system.Timezone != nil && len(*system.Timezone) > 128 {
		t.Fatalf("timezone too long: %q", *system.Timezone)
	}

	uptime, err := ReadUptime("")
	if err != nil || uptime < 0 {
		t.Fatalf("ReadUptime = %d, %v", uptime, err)
	}
	provider := windowsNativeSystemProvider{}
	if providerUptime, providerErr := provider.UptimeSeconds(); providerErr != nil || providerUptime < 0 {
		t.Fatalf("UptimeSeconds = %d, %v", providerUptime, providerErr)
	}

	major, minor, build := provider.KernelVersion()
	if major == 0 || build == 0 {
		t.Fatalf("kernel version = %d.%d.%d", major, minor, build)
	}
	versionInfo := provider.VersionInfo()
	if versionInfo.CurrentBuildNumber == "" && versionInfo.ProductName == "" {
		t.Fatalf("registry version info unavailable: %+v", versionInfo)
	}
	if count, countErr := provider.ProcessCount(); countErr != nil || count == nil || *count <= 0 {
		t.Fatalf("ProcessCount = %v, %v", count, countErr)
	}
}

func TestWindowsBootIDStableWithinBoot(t *testing.T) {
	first := BootID("")
	if first == "" || first == "unknown-boot" {
		t.Fatalf("BootID = %q", first)
	}
	if second := BootID("ignored-root"); second != first {
		t.Fatalf("BootID is not stable: %q vs %q", first, second)
	}
	set := &Set{Root: "ignored-root"}
	if third := set.BootID(); third != first {
		t.Fatalf("Set.BootID = %q, want %q", third, first)
	}
	if strings.Contains(first, " ") {
		t.Fatalf("BootID contains whitespace: %q", first)
	}
}
