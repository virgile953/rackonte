//go:build linux

package collectors

import (
	"context"
	"testing"
)

func TestCollectHardwareInventory(t *testing.T) {
	root := t.TempDir()
	writeTestFile(t, root, "proc/cpuinfo", `processor	: 0
model name	: Test CPU
physical id	: 0
core id		: 0

processor	: 1
model name	: Test CPU
physical id	: 0
core id		: 1
`)
	writeTestFile(t, root, "proc/meminfo", "MemTotal: 8000000 kB\n")
	writeTestFile(t, root, "sys/block/sda/device/model", "Test SSD\n")
	writeTestFile(t, root, "sys/block/sda/size", "1000\n")
	writeTestFile(t, root, "sys/block/sda/queue/rotational", "0\n")
	writeTestFile(t, root, "sys/class/dmi/id/board_vendor", "Board Vendor\n")
	writeTestFile(t, root, "sys/class/dmi/id/board_name", "Board Name\n")
	writeTestFile(t, root, "sys/class/dmi/id/bios_version", "1.2.3\n")
	writeTestFile(t, root, "sys/class/dmi/id/product_name", "KVM\n")
	writeTestFile(t, root, "sys/class/drm/card0/device/vendor", "0x10de\n")
	set := &Set{Root: root}
	hardware, err := set.Hardware(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if hardware.CPUModel == nil || *hardware.CPUModel != "Test CPU" {
		t.Fatalf("cpu model = %+v", hardware.CPUModel)
	}
	if hardware.PhysicalCores == nil || *hardware.PhysicalCores != 2 || hardware.LogicalCores == nil || *hardware.LogicalCores != 2 {
		t.Fatalf("core counts = %+v / %+v", hardware.PhysicalCores, hardware.LogicalCores)
	}
	if hardware.TotalMemoryBytes == nil || *hardware.TotalMemoryBytes != 8000000*1024 {
		t.Fatalf("memory = %+v", hardware.TotalMemoryBytes)
	}
	if len(hardware.StorageDevices) != 1 || hardware.StorageDevices[0].Name != "sda" {
		t.Fatalf("storage = %+v", hardware.StorageDevices)
	}
	if hardware.StorageDevices[0].SizeBytes == nil || *hardware.StorageDevices[0].SizeBytes != 512000 {
		t.Fatalf("storage size = %+v", hardware.StorageDevices[0].SizeBytes)
	}
	if hardware.Virtualization == nil || *hardware.Virtualization != "KVM" {
		t.Fatalf("virtualization = %+v", hardware.Virtualization)
	}
	if hardware.GPUs == nil || hardware.StorageDevices == nil || hardware.ThermalSensors == nil {
		t.Fatalf("inventory arrays must be non-nil: %+v", hardware)
	}
	summary := HardwareSummary(hardware)
	if summary.CPUModel == nil || *summary.CPUModel != "Test CPU" || summary.TotalMemoryBytes == nil {
		t.Fatalf("summary = %+v", summary)
	}
}
