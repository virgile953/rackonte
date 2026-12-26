package shared

import (
	"regexp"
	"testing"
	"time"
)

func TestBackoffBounds(t *testing.T) {
	uuidPattern := regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	for attempt := 0; attempt < 25; attempt++ {
		delay := BackoffDelay(attempt, 1000, 60000, 0.3)
		if delay < 250*time.Millisecond || delay > 60*time.Second {
			t.Fatalf("attempt %d delay = %s", attempt, delay)
		}
	}
	if delay := BackoffDelay(-5, 1000, 60000, 0); delay != time.Second {
		t.Fatalf("negative attempt delay = %s", delay)
	}
	if !uuidPattern.MatchString(NewUUID()) {
		t.Fatalf("UUID format invalid: %s", NewUUID())
	}
}

func TestInterfaceClassification(t *testing.T) {
	cases := map[string]string{
		"lo":         ClassLoopback,
		"tailscale0": ClassTailscale,
		"docker0":    ClassDocker,
		"br-abcdef":  ClassDocker,
		"veth123":    ClassDocker,
		"virbr0":     ClassVirtual,
		"wg0":        ClassTunnel,
		"wlp2s0":     ClassWireless,
		"eth0":       ClassEthernet,
		"enp3s0":     ClassEthernet,
		"bond0":      ClassEthernet,
		"weird-dev":  ClassUnknown,
	}
	for name, expected := range cases {
		if actual := ClassifyInterface(name); actual != expected {
			t.Fatalf("%s classified %s, want %s", name, actual, expected)
		}
	}
}

func TestWindowsInterfaceClassification(t *testing.T) {
	cases := []struct {
		name        string
		description string
		expected    string
	}{
		{"Ethernet", "Intel(R) Ethernet Connection (2) I219-LM", ClassEthernet},
		{"Ethernet 2", "Realtek PCIe GbE Family Controller", ClassEthernet},
		{"Local Area Connection", "Intel(R) 82574L Gigabit Network Connection", ClassEthernet},
		{"Wi-Fi", "Intel(R) Wi-Fi 6 AX201 160MHz", ClassWireless},
		{"Wi-Fi 2", "Realtek 8822CE Wireless LAN 802.11ac PCI-E NIC", ClassWireless},
		{"vEthernet (Default Switch)", "Hyper-V Virtual Ethernet Adapter", ClassVirtual},
		{"vEthernet (WSL)", "Hyper-V Virtual Ethernet Adapter", ClassVirtual},
		{"vEthernet (docker-desktop)", "Hyper-V Virtual Ethernet Adapter", ClassDocker},
		{"Docker", "Docker Virtual Ethernet Adapter", ClassDocker},
		{"Tailscale", "Tailscale Tunnel", ClassTailscale},
		{"Loopback Pseudo-Interface 1", "Microsoft Loopback Adapter", ClassLoopback},
		{"Local Area Connection* 1", "Microsoft Wi-Fi Direct Virtual Adapter", ClassVirtual},
		{"OpenVPN Data Channel Offload", "TAP-Windows Adapter V9", ClassTunnel},
		{"WireGuard Tunnel", "WireGuard Tunnel", ClassTunnel},
		{"Bluetooth Device (Personal Area Network)", "Bluetooth Device (Personal Area Network)", ClassUnknown},
		{"WAN Miniport (IP)", "WAN Miniport (IP)", ClassTunnel},
		{"Npcap Loopback Adapter", "Npcap Loopback Adapter", ClassLoopback},
		{"Ethernet", "Hyper-V Virtual Ethernet Adapter", ClassVirtual},
	}
	for _, tc := range cases {
		if actual := ClassifyInterfaceWithDescription(tc.name, tc.description); actual != tc.expected {
			t.Errorf("ClassifyInterfaceWithDescription(%q, %q) = %s, want %s", tc.name, tc.description, actual, tc.expected)
		}
		if tc.description == "" {
			if actual := ClassifyInterface(tc.name); actual != tc.expected {
				t.Errorf("ClassifyInterface(%q) = %s, want %s", tc.name, actual, tc.expected)
			}
		}
	}
}

func TestIntervalsAndTruncation(t *testing.T) {
	if value := CollectionInterval(map[string]int{"cpu": 1}, "cpu"); value != IntervalMin {
		t.Fatalf("clamped interval = %d", value)
	}
	if value := CollectionInterval(nil, "cpu"); value != 5000 {
		t.Fatalf("default interval = %d", value)
	}
	if value := HeartbeatInterval(map[string]int{"heartbeat": 1}); value != 5*time.Second {
		t.Fatalf("heartbeat clamp = %s", value)
	}
	if value := SnapshotInterval(map[string]int{"cpu": 5000, "memory": 20000}); value != 5*time.Second {
		t.Fatalf("snapshot interval = %s", value)
	}
	if value := SnapshotInterval(map[string]int{"cpu": 1000, "memory": 5000}); value != 2*time.Second {
		t.Fatalf("snapshot floor = %s", value)
	}
	if value := TruncateBytes("héllo", 2); value != "h" {
		t.Fatalf("truncate = %q", value)
	}
}
