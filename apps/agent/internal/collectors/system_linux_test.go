//go:build linux

package collectors

import "testing"

func TestCollectSystem(t *testing.T) {
	t.Setenv("TZ", "")
	root := t.TempDir()
	writeTestFile(t, root, "etc/os-release", `NAME="Ubuntu"
VERSION_ID="24.04"
`)
	writeTestFile(t, root, "etc/timezone", "Europe/Paris\n")
	writeTestFile(t, root, "proc/uptime", "3600.50 100.00\n")
	writeTestFile(t, root, "proc/sys/kernel/osrelease", "6.8.0-test\n")
	writeTestFile(t, root, "proc/sys/kernel/random/boot_id", "boot-fake\n")
	for _, pid := range []string{"1", "42", "not-a-pid"} {
		if err := mkdirTest(t, root, "proc/"+pid); err != nil {
			t.Fatal(err)
		}
	}
	set := &Set{Root: root}
	system, err := set.System()
	if err != nil {
		t.Fatal(err)
	}
	if system.Distribution != "Ubuntu" || system.DistributionVersion != "24.04" || system.Kernel != "6.8.0-test" {
		t.Fatalf("system identity wrong: %+v", system)
	}
	if system.Arch == "" || system.Hostname == "" {
		t.Fatalf("normalized identity missing: %+v", system)
	}
	if system.Platform != "linux" {
		t.Fatalf("platform = %q, want linux", system.Platform)
	}
	if system.ProcessCount == nil || *system.ProcessCount != 2 {
		t.Fatalf("process count = %+v", system.ProcessCount)
	}
	if system.Timezone == nil || *system.Timezone != "Europe/Paris" {
		t.Fatalf("timezone = %+v", system.Timezone)
	}
	if set.BootID() != "boot-fake" {
		t.Fatalf("boot id = %s", set.BootID())
	}
}

func TestCollectTemperatures(t *testing.T) {
	root := t.TempDir()
	writeTestFile(t, root, "sys/class/hwmon/hwmon1/name", "coretemp\n")
	writeTestFile(t, root, "sys/class/hwmon/hwmon1/temp1_input", "45000\n")
	writeTestFile(t, root, "sys/class/hwmon/hwmon1/temp1_label", "Package id 0\n")
	writeTestFile(t, root, "sys/class/hwmon/hwmon1/temp2_input", "999000\n")
	writeTestFile(t, root, "sys/class/hwmon/hwmon0/name", "nvme\n")
	writeTestFile(t, root, "sys/class/hwmon/hwmon0/temp1_input", "38000\n")
	set := &Set{Root: root}
	samples, err := set.Temperatures()
	if err != nil {
		t.Fatal(err)
	}
	if len(samples) != 2 {
		t.Fatalf("temperature samples = %+v", samples)
	}
	if samples[0].Sensor != "nvme/1" || samples[0].Label == nil || *samples[0].Label != "nvme" {
		t.Fatalf("first sample wrong: %+v", samples[0])
	}
	if samples[1].Sensor != "coretemp/1" || samples[1].Celsius != 45 || samples[1].Label == nil || *samples[1].Label != "Package id 0" {
		t.Fatalf("second sample wrong: %+v", samples[1])
	}
}
