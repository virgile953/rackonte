package protocol

import (
	"encoding/json"
	"strings"
	"testing"
)

func testSnapshot() TelemetrySnapshot {
	load := 0.5
	physical := 4
	return TelemetrySnapshot{
		CPU: CpuSample{
			UsagePct: 12.5, UserPct: 7, SystemPct: 3, IdlePct: 80, IowaitPct: 2,
			StealPct: 0, PerCorePct: []*float64{&load, nil}, Load1: &load,
			PhysicalCores: &physical, LogicalCores: 8,
		},
		Memory: MemorySample{
			TotalBytes: 8 << 30, UsedBytes: 4 << 30, AvailableBytes: 4 << 30,
			SwapTotalBytes: 0, SwapUsedBytes: 0,
		},
		UptimeSeconds: 100,
		ProcessCount:  nil,
		Filesystems:   []FilesystemSample{},
		Disks:         []DiskSample{},
		Network:       []NetworkInterfaceSample{},
		Temperatures:  []TemperatureSample{},
	}
}

func TestDiskSampleJSONShape(t *testing.T) {
	disk := DiskSample{
		Device:         "sda",
		ReadBytes:      1024,
		WriteBytes:     2048,
		ReadOps:        10,
		WriteOps:       20,
		ReadBps:        nil,
		WriteBps:       nil,
		UtilizationPct: nil,
		LatencyMs:      nil,
		Model:          nil,
	}
	raw, err := json.Marshal(disk)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{
		"readIops", "writeIops", "readLatencyMs", "writeLatencyMs", "queueLength",
	} {
		value, present := decoded[key]
		if !present || value != nil {
			t.Fatalf("disk.%s should be explicit null, got %#v (present=%v)", key, value, present)
		}
	}

	readIops, writeIops := 12.5, 34.5
	readLatency, writeLatency, queue := 1.25, 2.5, 3.75
	disk.ReadIops = &readIops
	disk.WriteIops = &writeIops
	disk.ReadLatencyMs = &readLatency
	disk.WriteLatencyMs = &writeLatency
	disk.QueueLength = &queue
	raw, err = json.Marshal(disk)
	if err != nil {
		t.Fatal(err)
	}
	var roundTrip DiskSample
	if err := json.Unmarshal(raw, &roundTrip); err != nil {
		t.Fatal(err)
	}
	if roundTrip.ReadIops == nil || *roundTrip.ReadIops != readIops ||
		roundTrip.WriteIops == nil || *roundTrip.WriteIops != writeIops ||
		roundTrip.ReadLatencyMs == nil || *roundTrip.ReadLatencyMs != readLatency ||
		roundTrip.WriteLatencyMs == nil || *roundTrip.WriteLatencyMs != writeLatency ||
		roundTrip.QueueLength == nil || *roundTrip.QueueLength != queue {
		t.Fatalf("disk round-trip mismatch: %+v (%s)", roundTrip, raw)
	}
}

func TestTelemetryBatchJSONShape(t *testing.T) {
	message := TelemetryBatchMessage{
		Type: "telemetry_batch", BootID: "boot", SessionID: "session-1234",
		Items: []TelemetryItem{{Seq: 1, ObservedAt: 123, Snapshot: testSnapshot()}},
	}
	raw, err := json.Marshal(message)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	items := decoded["items"].([]any)
	snapshot := items[0].(map[string]any)["snapshot"].(map[string]any)
	for _, key := range []string{"filesystems", "disks", "network", "temperatures"} {
		value, ok := snapshot[key].([]any)
		if !ok {
			t.Fatalf("%s should be an array, got %#v", key, snapshot[key])
		}
		if len(value) != 0 {
			t.Fatalf("%s should be empty", key)
		}
	}
	if _, present := snapshot["gpus"]; present {
		t.Fatal("empty optional gpus should be omitted")
	}
	cpu := snapshot["cpu"].(map[string]any)
	for _, key := range []string{"load5", "load15", "frequencyMhz", "temperatureMaxC"} {
		if value, present := cpu[key]; !present || value != nil {
			t.Fatalf("cpu.%s should be explicit null, got %#v", key, value)
		}
	}
	memory := snapshot["memory"].(map[string]any)
	if memory["cachedBytes"] != nil || memory["buffersBytes"] != nil {
		t.Fatal("unavailable memory fields should be null")
	}
	if snapshot["processCount"] != nil {
		t.Fatal("nullable processCount should be null")
	}
	if len(raw) >= AgentMessageMaxBytes {
		t.Fatal("test message unexpectedly oversized")
	}
}

func TestSingleTelemetryShape(t *testing.T) {
	message := TelemetryMessage{
		Type: "telemetry", Seq: 7, BootID: "boot", SessionID: "session-1234",
		ObservedAt: 123, Snapshot: testSnapshot(),
	}
	raw, err := json.Marshal(message)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded["type"] != "telemetry" || decoded["seq"] != float64(7) {
		t.Fatalf("single telemetry shape = %s", raw)
	}
	if _, ok := decoded["snapshot"].(map[string]any); !ok {
		t.Fatal("snapshot missing")
	}
}

func TestAnnouncementShape(t *testing.T) {
	message := Announcement{
		Type: "announce", Seq: 1, ProtocolVersion: 1, AgentVersion: "0.5.0",
		MachineID: "machine-123", BootID: "boot", SessionID: "session-123",
		Hostname: "host", StartedAt: 1,
		OS:              AnnouncementOS{Distribution: "Debian", Arch: "x86_64"},
		HardwareSummary: HardwareSummary{},
		Collectors:      []CollectorState{},
		Interfaces:      []AnnouncementInterface{},
		Tailscale:       nil,
		Capabilities:    []string{"commands"},
	}
	raw, err := json.Marshal(message)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded["hostname"] != "host" || decoded["protocolVersion"] != float64(1) {
		t.Fatalf("unexpected announcement: %s", raw)
	}
	if _, ok := decoded["collectors"].([]any); !ok {
		t.Fatal("collectors must be an array")
	}
	if _, ok := decoded["interfaces"].([]any); !ok {
		t.Fatal("interfaces must be an array")
	}
}

func TestParseServerMessages(t *testing.T) {
	cases := []struct {
		name  string
		input string
		check func(t *testing.T, value any)
	}{
		{
			name:  "hello",
			input: `{"type":"hello_ok","protocolVersion":1,"serverTime":123,"machineId":"machine-1","config":{"intervals":{"cpu":5000},"enabledCollectors":[]}}`,
			check: func(t *testing.T, value any) {
				hello := value.(*ServerHello)
				if hello.Config.Intervals["cpu"] != 5000 {
					t.Fatal("interval missing")
				}
				if hello.Config.EnabledCollectors == nil || len(*hello.Config.EnabledCollectors) != 0 {
					t.Fatal("empty enabled list was not preserved")
				}
			},
		},
		{
			name:  "ack",
			input: `{"type":"ack","ackSeq":42,"serverTime":123}`,
			check: func(t *testing.T, value any) {
				if value.(*ServerAck).AckSeq != 42 {
					t.Fatal("ack sequence mismatch")
				}
			},
		},
		{
			name:  "config",
			input: `{"type":"config","config":{"dockerEnabled":false,"updatesEnabled":true}}`,
			check: func(t *testing.T, value any) {
				config := value.(*ServerConfig).Config
				if config.DockerEnabled == nil || *config.DockerEnabled {
					t.Fatal("dockerEnabled not parsed")
				}
			},
		},
		{
			name:  "error",
			input: `{"type":"error","code":"rate_limited","message":"slow down","fatal":false}`,
			check: func(t *testing.T, value any) {
				if value.(*ServerError).Code != "rate_limited" {
					t.Fatal("error code mismatch")
				}
			},
		},
		{
			name:  "revoked",
			input: `{"type":"revoked","reason":"credential rotated"}`,
			check: func(t *testing.T, value any) {
				if value.(*ServerRevoked).Reason != "credential rotated" {
					t.Fatal("reason mismatch")
				}
			},
		},
		{
			name:  "command",
			input: `{"type":"command","requestId":"request-123","command":"refresh_services","payload":{},"deadline":9999999999999}`,
			check: func(t *testing.T, value any) {
				if value.(*AgentCommand).Command != "refresh_services" {
					t.Fatal("command mismatch")
				}
			},
		},
		{
			name:  "latency plan",
			input: `{"type":"latency_plan","revision":"rev-1","targets":[{"targetMachineId":"machine-2","transport":"tailscale","method":"tcp","address":"100.64.0.2","port":443,"intervalSeconds":60,"offsetSeconds":5}]}`,
			check: func(t *testing.T, value any) {
				plan := value.(*LatencyPlan)
				if len(plan.Targets) != 1 || *plan.Targets[0].Port != 443 {
					t.Fatal("latency target mismatch")
				}
			},
		},
		{
			name:  "speedtest start",
			input: `{"type":"command","requestId":"request-123","command":"speedtest_start","payload":{"testId":"test-1234"},"deadline":9999999999999}`,
			check: func(t *testing.T, value any) {
				command := value.(*AgentCommand)
				if command.Command != "speedtest_start" || command.Payload["testId"] != "test-1234" {
					t.Fatal("speedtest command mismatch")
				}
			},
		},
		{
			name:  "speedtest cancel",
			input: `{"type":"command","requestId":"request-123","command":"speedtest_cancel","payload":{"testId":"test-1234"},"deadline":9999999999999}`,
			check: func(t *testing.T, value any) {
				if value.(*AgentCommand).Command != "speedtest_cancel" {
					t.Fatal("speedtest cancel mismatch")
				}
			},
		},
		{
			name:  "speedtest probe",
			input: `{"type":"command","requestId":"request-123","command":"speedtest_probe","payload":{"serverId":"scaleway-vitry","host":"ping.online.net","ports":[5200],"timeoutMs":5000},"deadline":9999999999999}`,
			check: func(t *testing.T, value any) {
				command := value.(*AgentCommand)
				if command.Command != "speedtest_probe" || command.Payload["serverId"] != "scaleway-vitry" {
					t.Fatal("speedtest probe mismatch")
				}
			},
		},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			value, err := ParseServerMessage([]byte(testCase.input))
			if err != nil {
				t.Fatal(err)
			}
			testCase.check(t, value)
		})
	}
}

func TestParseServerMessagesRejectsInvalid(t *testing.T) {
	inputs := []string{
		`not json`,
		`{"type":"unknown"}`,
		`{"type":"command","requestId":"short","command":"refresh_services","payload":{},"deadline":1}`,
		`{"type":"command","requestId":"request-123","command":"rm_rf","payload":{},"deadline":1}`,
		`{"type":"latency_plan","revision":"rev","targets":[{"targetMachineId":"machine-2","transport":"tailscale","method":"tcp","address":"x","port":0,"intervalSeconds":60,"offsetSeconds":0}]}`,
		`{"type":"latency_plan","revision":"rev","targets":[{"targetMachineId":"machine-2","transport":"tailscale","method":"tcp","address":"x","port":443,"intervalSeconds":5,"offsetSeconds":0}]}`,
	}
	for _, input := range inputs {
		if _, err := ParseServerMessage([]byte(input)); err == nil {
			t.Fatalf("expected rejection for %s", input)
		}
	}
}

func TestCommandResultNullableFields(t *testing.T) {
	raw, err := json.Marshal(CommandResultMessage{
		Type: "command_result", BootID: "boot", SessionID: "session-123",
		RequestID: "request-123", OK: false, CompletedAt: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"error":null`) || !strings.Contains(string(raw), `"result":null`) {
		t.Fatalf("command result nulls missing: %s", raw)
	}
}
