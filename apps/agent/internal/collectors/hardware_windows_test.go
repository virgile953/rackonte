//go:build windows

package collectors

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestWindowsNativeHardwareCollectorSmoke(t *testing.T) {
	smbios := readWindowsSMBIOS()
	if len(smbios) > 0 {
		parsed := parseSMBIOS(smbios)
		if parsed.SystemManufacturer == "" && parsed.BIOSVersion == "" && len(parsed.MemoryModules) == 0 {
			t.Logf("SMBIOS table present but produced no parsed facts")
		}
	}
	provider := windowsNativeHardwareProvider{}
	status, err := readWindowsGlobalMemoryStatus()
	if err != nil || status.TotalPhys == 0 {
		t.Fatalf("GlobalMemoryStatusEx failed: %+v %v", status, err)
	}
	if total := provider.TotalMemoryBytes(); total == nil || *total <= 0 {
		t.Fatalf("TotalMemoryBytes = %+v", total)
	}
	if gpus := provider.GPUs(context.Background()); gpus == nil {
		t.Fatal("GPU inventory must be non-nil")
	}
	if devices := provider.StorageDevices(); devices == nil {
		t.Fatal("storage inventory must be non-nil")
	}
	if firmware := provider.Firmware(); firmware.HyperVGuest && firmware.SystemManufacturer == "" {
		t.Fatalf("firmware provider returned incomplete facts: %+v", firmware)
	}

	set := &Set{Now: time.Now}
	inventory, err := set.Hardware(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if inventory.PhysicalCores == nil || *inventory.PhysicalCores <= 0 {
		t.Fatalf("physical cores = %+v", inventory.PhysicalCores)
	}
	if inventory.LogicalCores == nil || *inventory.LogicalCores <= 0 {
		t.Fatalf("logical cores = %+v", inventory.LogicalCores)
	}
	if inventory.TotalMemoryBytes == nil || *inventory.TotalMemoryBytes <= 0 {
		t.Fatalf("total memory = %+v", inventory.TotalMemoryBytes)
	}
	if inventory.Motherboard == nil || inventory.BIOS == nil {
		t.Fatalf("motherboard/BIOS must be non-nil: %+v", inventory)
	}
	if inventory.GPUs == nil || inventory.StorageDevices == nil || inventory.ThermalSensors == nil {
		t.Fatalf("inventory arrays must be non-nil: %+v", inventory)
	}
	for _, device := range inventory.StorageDevices {
		if device.SmartHealthy != nil {
			t.Fatalf("storage health must not be invented: %+v", device)
		}
	}
	summary := HardwareSummary(inventory)
	if summary.CPUModel == nil || *summary.CPUModel == "" {
		t.Fatalf("summary cpu model = %+v", summary.CPUModel)
	}
}

func TestWindowsHardwareStorageBusTypeNVMeConstant(t *testing.T) {
	if hardwareStorageBusTypeNVMe != 17 {
		t.Fatalf("hardwareStorageBusTypeNVMe = %d, want 17 (BusTypeNvme; 16 is BusTypeSpaces)", hardwareStorageBusTypeNVMe)
	}
}

func TestWindowsHardwareRespectsCanceledContext(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	set := &Set{}
	if _, err := set.Hardware(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("Hardware error = %v, want context.Canceled", err)
	}
}
