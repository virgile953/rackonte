package collectors

import (
	"math"
	"strconv"
	"strings"
	"testing"
)

func TestBuildNetworkSamplesWindowsFixturesAndRates(t *testing.T) {
	previous := make(map[string]networkCounters)
	linkUp := true
	speed := 1000.0
	readings := []networkReading{
		{
			ID: "{00000000-0000-0000-0000-000000000001}", Name: "Ethernet",
			Description: "Intel(R) Ethernet Connection (2) I219-LM", IfType: 6,
			RxBytes: 5000, TxBytes: 7000, RxPackets: 50, TxPackets: 70,
			RxErrors: 1, TxErrors: 3, RxDropped: 2, TxDropped: 4,
			LinkUp: &linkUp, SpeedMbps: &speed,
			Addresses: []string{"192.168.1.10", "fe80::1", "192.168.1.10"},
			MTU:       1500, MAC: "00:11:22:33:44:55",
		},
		{
			ID: "{00000000-0000-0000-0000-000000000002}", Name: "Wi-Fi",
			Description: "Intel(R) Wi-Fi 6 AX201 160MHz", IfType: 71,
			RxBytes: 100, TxBytes: 200, LinkUp: &linkUp,
		},
		{
			ID: "{00000000-0000-0000-0000-000000000003}", Name: "vEthernet (Default Switch)",
			Description: "Hyper-V Virtual Ethernet Adapter", IfType: 6,
			RxBytes: 10, TxBytes: 20,
		},
		{
			ID: "{00000000-0000-0000-0000-000000000004}", Name: "vEthernet (WSL)",
			Description: "Hyper-V Virtual Ethernet Adapter", IfType: 6,
			RxBytes: 30, TxBytes: 40,
		},
		{
			ID: "{00000000-0000-0000-0000-000000000005}", Name: "Tailscale",
			Description: "Tailscale Tunnel", IfType: 6,
			RxBytes: 50, TxBytes: 60,
		},
		{
			ID: "{00000000-0000-0000-0000-000000000006}", Name: "OpenVPN Data Channel Offload",
			Description: "TAP-Windows Adapter V9", IfType: 6,
			RxBytes: 70, TxBytes: 80,
		},
		{
			ID: "{00000000-0000-0000-0000-000000000007}", Name: "Loopback Pseudo-Interface 1",
			Description: "Microsoft Loopback Adapter", IfType: 24,
			RxBytes: 90, TxBytes: 100,
		},
		{
			ID: "{00000000-0000-0000-0000-000000000008}", Name: "vEthernet (docker-desktop)",
			Description: "Hyper-V Virtual Ethernet Adapter", IfType: 6,
			RxBytes: 110, TxBytes: 120,
		},
	}
	now := int64(1_000_000)
	first := buildNetworkSamples(now, readings, previous)
	if len(first) != len(readings) {
		t.Fatalf("samples = %d, want %d", len(first), len(readings))
	}
	ethernet := first[0]
	if ethernet.Interface != readings[0].ID {
		t.Fatalf("stable interface id = %q", ethernet.Interface)
	}
	if ethernet.RxBytes != 5000 || ethernet.TxBytes != 7000 || ethernet.RxPackets != 50 ||
		ethernet.TxPackets != 70 || ethernet.RxErrors != 1 || ethernet.TxErrors != 3 ||
		ethernet.RxDropped != 2 || ethernet.TxDropped != 4 {
		t.Fatalf("counter mapping = %+v", ethernet)
	}
	if ethernet.RxBps != nil || ethernet.TxBps != nil {
		t.Fatalf("first rates should be nil: %+v", ethernet)
	}
	if ethernet.LinkUp == nil || !*ethernet.LinkUp || ethernet.SpeedMbps == nil || *ethernet.SpeedMbps != 1000 {
		t.Fatalf("link state = %+v", ethernet)
	}
	if len(ethernet.Addresses) != 2 || ethernet.Addresses[0] != "192.168.1.10" || ethernet.Addresses[1] != "fe80::1" {
		t.Fatalf("addresses = %+v", ethernet.Addresses)
	}
	if ethernet.Name == nil || *ethernet.Name != "Ethernet" ||
		ethernet.Description == nil || *ethernet.Description != "Intel(R) Ethernet Connection (2) I219-LM" ||
		ethernet.MAC == nil || *ethernet.MAC != "00:11:22:33:44:55" ||
		ethernet.MTU == nil || *ethernet.MTU != 1500 {
		t.Fatalf("identity metadata = %+v", ethernet)
	}
	expectedClasses := map[string]string{
		"{00000000-0000-0000-0000-000000000001}": "ethernet",
		"{00000000-0000-0000-0000-000000000002}": "wireless",
		"{00000000-0000-0000-0000-000000000003}": "virtual",
		"{00000000-0000-0000-0000-000000000004}": "virtual",
		"{00000000-0000-0000-0000-000000000005}": "tailscale",
		"{00000000-0000-0000-0000-000000000006}": "tunnel",
		"{00000000-0000-0000-0000-000000000007}": "loopback",
		"{00000000-0000-0000-0000-000000000008}": "docker",
	}
	for _, sample := range first {
		if sample.Classification != expectedClasses[sample.Interface] {
			t.Errorf("%s classified %s, want %s", sample.Interface, sample.Classification, expectedClasses[sample.Interface])
		}
		if sample.Addresses == nil {
			t.Errorf("%s addresses must be a non-nil array", sample.Interface)
		}
	}

	// Rate calculation over 4 seconds; Wi-Fi counters reset (lower) must not
	// spill into negative/huge rates. Ethernet renamed but same GUID keeps its
	// baseline.
	now += 4000
	secondReadings := []networkReading{
		{
			ID: readings[0].ID, Name: "Ethernet 2",
			Description: "Intel(R) Ethernet Connection (2) I219-LM", IfType: 6,
			RxBytes: 15000, TxBytes: 11000,
		},
		{
			ID: readings[1].ID, Name: "Wi-Fi",
			Description: "Intel(R) Wi-Fi 6 AX201 160MHz", IfType: 71,
			RxBytes: 10, TxBytes: 600,
		},
	}
	second := buildNetworkSamples(now, secondReadings, previous)
	ethernet = second[0]
	if ethernet.RxBps == nil || math.Abs(*ethernet.RxBps-2500) > 0.001 {
		t.Fatalf("rx Bps = %v", ethernet.RxBps)
	}
	if ethernet.TxBps == nil || math.Abs(*ethernet.TxBps-1000) > 0.001 {
		t.Fatalf("tx Bps = %v", ethernet.TxBps)
	}
	if ethernet.Classification != "ethernet" {
		t.Fatalf("renamed adapter classification = %s", ethernet.Classification)
	}
	wifi := second[1]
	if wifi.RxBps != nil {
		t.Fatalf("reset rx should have nil rate: %v", *wifi.RxBps)
	}
	if wifi.TxBps == nil || math.Abs(*wifi.TxBps-100) > 0.001 {
		t.Fatalf("tx Bps = %v", wifi.TxBps)
	}

	// Rollover/reset baseline: next sample after reset computes normal rates.
	now += 4000
	third := buildNetworkSamples(now, []networkReading{{
		ID: readings[1].ID, Name: "Wi-Fi",
		Description: "Intel(R) Wi-Fi 6 AX201 160MHz", IfType: 71,
		RxBytes: 4010, TxBytes: 1000,
	}}, previous)
	wifi = third[0]
	if wifi.RxBps == nil || math.Abs(*wifi.RxBps-1000) > 0.001 {
		t.Fatalf("post-reset rx Bps = %v", wifi.RxBps)
	}
	if wifi.TxBps == nil || math.Abs(*wifi.TxBps-100) > 0.001 {
		t.Fatalf("post-reset tx Bps = %v", wifi.TxBps)
	}
	if _, exists := previous[readings[0].ID]; exists {
		t.Fatal("vanished interface baseline not deleted")
	}

	// Hot-plugged interface (same GUID after vanish) starts with nil rates.
	now += 4000
	fourth := buildNetworkSamples(now, []networkReading{{
		ID: readings[0].ID, Name: "Ethernet", Description: "Intel Ethernet", IfType: 6,
		RxBytes: 9999999, TxBytes: 9999999,
	}}, previous)
	if fourth[0].RxBps != nil || fourth[0].TxBps != nil {
		t.Fatalf("hot-plugged interface should have nil baseline rates: %+v", fourth[0])
	}
}

func TestClassifyAdapterInterface(t *testing.T) {
	cases := []struct {
		name        string
		description string
		ifType      uint32
		want        string
	}{
		{"以太网", "", 6, "ethernet"},
		{"Wi-Fi", "Intel(R) Wi-Fi 6 AX201", 71, "wireless"},
		{"Local Area Connection", "Intel(R) 82574L Gigabit Network Connection", 6, "ethernet"},
		{"vEthernet (WSL)", "Hyper-V Virtual Ethernet Adapter", 6, "virtual"},
		{"vethernet (wsl)", "", 6, "virtual"},
		{"Tailscale", "Tailscale Tunnel", 6, "tailscale"},
		{"Loopback Pseudo-Interface 1", "Microsoft Loopback Adapter", 24, "loopback"},
		{"Loopback Pseudo-Interface 1", "", 24, "loopback"},
		{"未知适配器", "", 24, "loopback"},
		{"未知适配器", "", 71, "wireless"},
		{"未知适配器", "", 131, "tunnel"},
		{"未知适配器", "", 23, "tunnel"},
		{"未知适配器", "", 1, "unknown"},
		{"eth0", "", 0, "ethernet"},
		{"lo", "", 0, "loopback"},
		{"wlp2s0", "", 0, "wireless"},
		{"weird-dev", "", 0, "unknown"},
	}
	for _, tc := range cases {
		if got := ClassifyAdapterInterface(tc.name, tc.description, tc.ifType); got != tc.want {
			t.Errorf("ClassifyAdapterInterface(%q, %q, %d) = %s, want %s", tc.name, tc.description, tc.ifType, got, tc.want)
		}
	}
}

func TestNetworkSampleBoundsAndAddressesNormalization(t *testing.T) {
	previous := make(map[string]networkCounters)
	longAddress := strings.Repeat("a", 200)
	readings := []networkReading{{
		ID: strings.Repeat("G", 100), Name: "Ethernet", IfType: 6,
		RxBytes: 10, Addresses: []string{"", " ", longAddress, longAddress},
	}}
	readings[0].ID = strings.Repeat("G", 100)
	samples := buildNetworkSamples(1000, readings, previous)
	if len(samples) != 1 {
		t.Fatalf("samples = %+v", samples)
	}
	if len(samples[0].Interface) != 64 {
		t.Fatalf("interface id len = %d", len(samples[0].Interface))
	}
	if len(samples[0].Addresses) != 1 || len(samples[0].Addresses[0]) != 128 {
		t.Fatalf("addresses normalization = %+v", samples[0].Addresses)
	}

	// More than 256 interfaces are bounded; duplicates IDs are ignored.
	many := make([]networkReading, 0, 300)
	for index := 0; index < 300; index++ {
		many = append(many, networkReading{ID: "if" + strconv.Itoa(index), RxBytes: 1})
	}
	many = append(many, networkReading{ID: "if0", RxBytes: 999})
	bounded := buildNetworkSamples(1000, many, make(map[string]networkCounters))
	if len(bounded) != 256 {
		t.Fatalf("bounded interfaces = %d, want 256", len(bounded))
	}
	if bounded[0].RxBytes != 1 {
		t.Fatalf("duplicate interface should keep first reading: %+v", bounded[0])
	}

	// Invalid counters are ignored instead of emitting negative wire values.
	invalid := buildNetworkSamples(1000, []networkReading{{ID: "bad", RxBytes: -1}}, make(map[string]networkCounters))
	if len(invalid) != 0 {
		t.Fatalf("negative counters emitted: %+v", invalid)
	}
}

func TestNetworkLinkSpeedAndGUIDFormatting(t *testing.T) {
	if speed := linkSpeedMbps(1_000_000_000, 0); speed == nil || *speed != 1000 {
		t.Fatalf("1Gbps = %v", speed)
	}
	if speed := linkSpeedMbps(0, 100_000_000); speed == nil || *speed != 100 {
		t.Fatalf("100Mbps fallback = %v", speed)
	}
	if speed := linkSpeedMbps(0, 0); speed != nil {
		t.Fatalf("zero speed = %v", speed)
	}
	if speed := linkSpeedMbps(^uint64(0), 0); speed != nil {
		t.Fatalf("bogus speed = %v", speed)
	}
	guid := formatInterfaceGUID(0x11223344, 0x5566, 0x7788, [8]byte{0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0x00})
	if guid != "{11223344-5566-7788-99aa-bbccddeeff00}" {
		t.Fatalf("guid = %q", guid)
	}
	if formatInterfaceGUID(0, 0, 0, [8]byte{}) != "" {
		t.Fatal("zero guid should be empty")
	}
	if got := saturatingSumUint64ToInt64(^uint64(0), 5); got != math.MaxInt64 {
		t.Fatalf("saturating sum = %d", got)
	}
	if got := saturatingSumUint64ToInt64(10, 20); got != 30 {
		t.Fatalf("sum = %d", got)
	}
}
