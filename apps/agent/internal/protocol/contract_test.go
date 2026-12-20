package protocol_test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

// TestProtocolFixtures emits representative agent->server messages so the
// TypeScript contract test can validate real Go JSON serialization. It also
// consumes the checked-in server->agent fixtures so the Go decoder sees the
// same bytes the Bun server produces.
//
// The test is opt-in because it writes files: scripts/protocol-test.ts sets
// CONTRACT_AGENT_OUT to a temporary directory and CONTRACT_SERVER_DIR to the
// repository fixtures. Running `go test ./...` on its own skips it.
func TestProtocolFixtures(t *testing.T) {
	out := os.Getenv("CONTRACT_AGENT_OUT")
	if out == "" {
		t.Skip("CONTRACT_AGENT_OUT is not set")
	}
	agentDir := filepath.Join(out, "ws")
	httpDir := filepath.Join(out, "http")
	if err := os.MkdirAll(agentDir, 0o755); err != nil {
		t.Fatalf("create agent fixture directory: %v", err)
	}
	if err := os.MkdirAll(httpDir, 0o755); err != nil {
		t.Fatalf("create http fixture directory: %v", err)
	}

	const (
		machineID = "machine-0001"
		sessionID = "session-0001"
		bootID    = "boot-0001"
		now       = int64(1767225600000)
	)

	f := func(value float64) *float64 { return &value }
	i := func(value int) *int { return &value }
	u := func(value int64) *int64 { return &value }
	s := func(value string) *string { return &value }
	b := func(value bool) *bool { return &value }

	collectors := []protocol.CollectorState{{
		Key:           protocol.CollectorCPU,
		Available:     true,
		Detail:        nil,
		LastSuccessAt: u(now),
		LastErrorAt:   nil,
		LastError:     nil,
	}}
	snapshot := protocol.TelemetrySnapshot{
		CPU: protocol.CpuSample{
			UsagePct:        12.5,
			UserPct:         8.25,
			SystemPct:       4.25,
			IdlePct:         87.5,
			IowaitPct:       0,
			StealPct:        0,
			PerCorePct:      []*float64{f(10), f(15)},
			Load1:           f(0.4),
			Load5:           f(0.35),
			Load15:          f(0.3),
			FrequencyMhz:    f(2600),
			TemperatureMaxC: f(48),
			PhysicalCores:   i(4),
			LogicalCores:    8,
		},
		Memory: protocol.MemorySample{
			TotalBytes:     8589934592,
			UsedBytes:      2147483648,
			AvailableBytes: 6442450944,
			CachedBytes:    u(1073741824),
			BuffersBytes:   u(134217728),
			SwapTotalBytes: 2147483648,
			SwapUsedBytes:  0,
		},
		UptimeSeconds: 864000,
		ProcessCount:  i(142),
		Filesystems: []protocol.FilesystemSample{{
			Mount:          "/",
			FSType:         "ext4",
			Device:         "/dev/vda1",
			TotalBytes:     107374182400,
			UsedBytes:      42949672960,
			AvailableBytes: 64424509440,
			ReadOnly:       false,
		}},
		Disks: []protocol.DiskSample{{
			Device:         "vda",
			ReadBytes:      1099511627776,
			WriteBytes:     549755813888,
			ReadOps:        1000000,
			WriteOps:       500000,
			ReadBps:        f(1024),
			WriteBps:       f(2048),
			UtilizationPct: f(1.5),
			LatencyMs:      f(0.4),
			Model:          s("Example SSD"),
		}},
		Network: []protocol.NetworkInterfaceSample{{
			Interface:      "eth0",
			RxBytes:        1099511627776,
			TxBytes:        274877906944,
			RxPackets:      2000000000,
			TxPackets:      1000000000,
			RxErrors:       0,
			TxErrors:       0,
			RxDropped:      12,
			TxDropped:      3,
			RxBps:          f(125000),
			TxBps:          f(64000),
			LinkUp:         b(true),
			SpeedMbps:      f(1000),
			Addresses:      []string{"192.0.2.10/24"},
			Classification: "public-vps",
		}},
		Temperatures: []protocol.TemperatureSample{{
			Sensor:  "cpu-thermal",
			Label:   s("CPU"),
			Celsius: 48.5,
		}},
		GPUs: []protocol.GpuSample{},
	}

	announcement := protocol.Announcement{
		Type:            "announce",
		Seq:             1,
		ProtocolVersion: protocol.ProtocolVersion,
		AgentVersion:    "0.6.0",
		MachineID:       machineID,
		BootID:          bootID,
		SessionID:       sessionID,
		Hostname:        "example-host",
		StartedAt:       now - 3600000,
		OS: protocol.AnnouncementOS{
			Distribution:        "Debian GNU/Linux",
			DistributionVersion: "12",
			Kernel:              "6.1.0-18-amd64",
			Arch:                "amd64",
		},
		HardwareSummary: protocol.HardwareSummary{
			CPUModel:         s("Example CPU"),
			PhysicalCores:    i(4),
			LogicalCores:     i(8),
			TotalMemoryBytes: u(8589934592),
		},
		Collectors:   collectors,
		Interfaces:   []protocol.AnnouncementInterface{{Name: "eth0", Classification: "public-vps", Addresses: []string{"192.0.2.10/24"}, SpeedMbps: f(1000), LinkUp: b(true)}},
		Tailscale:    nil,
		Capabilities: []string{"commands", "latency", "speedtest", "speedtest-fallback", "wol-relay"},
	}

	telemetryBatch := protocol.TelemetryBatchMessage{
		Type:      "telemetry_batch",
		BootID:    bootID,
		SessionID: sessionID,
		Items:     []protocol.TelemetryItem{{Seq: 2, ObservedAt: now, Snapshot: snapshot}},
	}

	// The largest integer JavaScript represents exactly. This keeps the wire
	// representation honest without sending a value that would round.
	largeSnapshot := snapshot
	largeSnapshot.Network = append([]protocol.NetworkInterfaceSample{}, snapshot.Network...)
	largeSnapshot.Network[0].RxBytes = 9007199254740991
	largeSnapshot.Network[0].TxBytes = 9007199254740991

	messages := map[string]any{
		"announce.json": announcement,
		"heartbeat.json": protocol.HeartbeatMessage{
			Type:          "heartbeat",
			Seq:           3,
			BootID:        bootID,
			SessionID:     sessionID,
			SentAt:        now,
			UptimeSeconds: u(864000),
		},
		"telemetry.json": protocol.TelemetryMessage{
			Type:       "telemetry",
			Seq:        4,
			BootID:     bootID,
			SessionID:  sessionID,
			ObservedAt: now,
			Snapshot:   snapshot,
		},
		"telemetry_batch.json": telemetryBatch,
		"telemetry_large_counters.json": protocol.TelemetryMessage{
			Type:       "telemetry",
			Seq:        4,
			BootID:     bootID,
			SessionID:  sessionID,
			ObservedAt: now,
			Snapshot:   largeSnapshot,
		},
		"inventory.json": protocol.InventoryMessage{
			Type:       "inventory",
			Seq:        5,
			BootID:     bootID,
			SessionID:  sessionID,
			ObservedAt: now,
			Inventory: protocol.Inventory{
				Hardware: protocol.HardwareInventory{
					CPUModel:         s("Example CPU"),
					PhysicalCores:    i(4),
					LogicalCores:     i(8),
					TotalMemoryBytes: u(8589934592),
					MemoryModules: []protocol.MemoryModule{{
						SizeBytes: u(4294967296),
						Type:      s("DDR4"),
						SpeedMhz:  u(3200),
						Locator:   s("DIMM_A1"),
					}},
					Motherboard:    &protocol.Motherboard{Vendor: s("Example"), Name: s("Board"), Version: s("1.0")},
					BIOS:           &protocol.BIOS{Vendor: s("Example"), Version: s("1.0"), Date: s("2024-01-01")},
					GPUs:           []protocol.HardwareGPU{},
					StorageDevices: []protocol.StorageDevice{{Name: "vda", Model: s("Example SSD"), SizeBytes: u(107374182400), Rotational: b(false), SmartHealthy: b(true)}},
					ThermalSensors: []string{"cpu-thermal"},
					Virtualization: s("kvm"),
				},
				System: protocol.SystemInventory{
					Hostname:            "example-host",
					Distribution:        "Debian GNU/Linux",
					DistributionVersion: "12",
					Kernel:              "6.1.0-18-amd64",
					Arch:                "amd64",
					BootTime:            u(now - 864000000),
					Timezone:            s("UTC"),
					ProcessCount:        i(142),
				},
				CollectedAt: now,
			},
			Tailscale: nil,
		},
		"containers.json": protocol.ContainersMessage{
			Type:       "containers",
			Seq:        6,
			BootID:     bootID,
			SessionID:  sessionID,
			ObservedAt: now,
			Containers: []protocol.Container{{
				ID:               "0123456789ab",
				Name:             "example-web",
				Image:            "example/web:1.0",
				State:            "running",
				Status:           s("Up 2 hours"),
				Health:           s("healthy"),
				RestartCount:     i(1),
				CPUPct:           f(2.5),
				MemoryBytes:      u(134217728),
				MemoryLimitBytes: u(536870912),
				NetworkRxBytes:   u(1048576),
				NetworkTxBytes:   u(524288),
				BlockReadBytes:   u(4096),
				BlockWriteBytes:  u(8192),
				CreatedAt:        u(now - 7200000),
				StartedAt:        u(now - 7200000),
			}},
		},
		"services.json": protocol.ServicesMessage{
			Type:       "services",
			Seq:        7,
			BootID:     bootID,
			SessionID:  sessionID,
			ObservedAt: now,
			Services: []protocol.Service{{
				Name:          "ssh.service",
				Description:   s("OpenBSD Secure Shell server"),
				LoadState:     "loaded",
				ActiveState:   "active",
				SubState:      "running",
				UnitFileState: s("enabled"),
				Failed:        false,
				LastChangedAt: u(now - 600000),
			}},
		},
		"updates.json": protocol.UpdatesMessage{
			Type:       "updates",
			Seq:        8,
			BootID:     bootID,
			SessionID:  sessionID,
			ObservedAt: now,
			Updates: protocol.Updates{
				PendingCount:   i(3),
				SecurityCount:  i(1),
				RebootRequired: b(false),
				CheckedAt:      now,
				Detail:         nil,
			},
		},
		"collector_status.json": protocol.CollectorStatusMessage{
			Type:       "collector_status",
			Seq:        9,
			BootID:     bootID,
			SessionID:  sessionID,
			ObservedAt: now,
			Collectors: collectors,
		},
		"processes.json": protocol.ProcessesMessage{
			Type:              "processes",
			Seq:               10,
			BootID:            bootID,
			SessionID:         sessionID,
			ObservedAt:        now,
			TotalProcessCount: 142,
			Processes: []protocol.ProcessSample{{
				PID:         1,
				StartedAt:   now - 864000000,
				Name:        "systemd",
				Command:     "systemd",
				State:       "S",
				Threads:     1,
				CPUPct:      f(0.1),
				CPULazyPct:  f(0.2),
				MemoryBytes: 12582912,
				MemoryPct:   0.15,
			}},
		},
		"shutdown.json": protocol.ShutdownMessage{
			Type:      "shutdown",
			Seq:       11,
			BootID:    bootID,
			SessionID: sessionID,
			At:        now,
			Reason:    "manual",
		},
		"command_result.json": protocol.CommandResultMessage{
			Type:        "command_result",
			BootID:      bootID,
			SessionID:   sessionID,
			RequestID:   "request-0001",
			OK:          true,
			CompletedAt: now,
			Error:       nil,
			Result:      map[string]any{"refreshed": true},
		},
		"latency_report.json": protocol.LatencyReportMessage{
			Type:       "latency_report",
			BootID:     bootID,
			SessionID:  sessionID,
			BatchID:    "batch-0001",
			ObservedAt: now,
			Measurements: []protocol.LatencyMeasurement{{
				TargetMachineID:  "machine-0002",
				Transport:        "tailscale",
				Method:           "icmp",
				Address:          "100.64.0.2",
				ObservedAt:       now,
				MinRTTMs:         f(12.5),
				AvgRTTMs:         f(13.5),
				MaxRTTMs:         f(15),
				JitterMs:         f(0.8),
				PacketLossPct:    f(0),
				ProbeCount:       5,
				SuccessCount:     5,
				Reachable:        true,
				DirectConnection: b(true),
				Relayed:          b(false),
				Error:            nil,
			}},
		},
		"speedtest_progress.json": protocol.SpeedtestProgressMessage{
			Type:                     "speedtest_progress",
			BootID:                   bootID,
			SessionID:                sessionID,
			TestID:                   "speedtest-0001",
			ObservedAt:               now,
			Phase:                    "download",
			Progress:                 0.5,
			CurrentMbps:              f(940.5),
			LatencyMs:                f(4.2),
			JitterMs:                 f(0.3),
			DownloadMbps:             f(940.5),
			UploadMbps:               nil,
			Bytes:                    104857600,
			ElapsedMs:                5000,
			Error:                    nil,
			ErrorCode:                nil,
			ServerID:                 s("server-0001"),
			ServerName:               s("Example Speedtest"),
			ServerHost:               s("speedtest.example.com"),
			ResolvedIP:               s("192.0.2.20"),
			Transport:                s("tcp"),
			CurrentPort:              i(5201),
			DownloadPort:             i(5201),
			UploadPort:               i(5202),
			EffectiveStreams:         i(4),
			ActualDownloadDurationMs: u(5000),
			ActualUploadDurationMs:   nil,
			Attempt:                  i(1),
			MaxAttempts:              i(3),
			Endpoint:                 s("speedtest.example.com:5201"),
			SelectionMs:              u(120),
			Attempts: []protocol.SpeedtestAttempt{{
				ServerID:   "server-0001",
				ServerName: "Example Speedtest",
				Host:       "speedtest.example.com",
				Port:       5201,
				Phase:      "download",
				Reason:     "selected",
				Code:       nil,
				At:         now,
				Connected:  true,
			}},
			ServerFallbacks: []protocol.SpeedtestFallback{},
		},
	}

	monitoringConfig := &protocol.MonitoringConfigSnapshot{
		SchemaVersion: protocol.MonitoringConfigSchemaVersion,
		Mode:          "managed",
		Revision:      3,
		Generation:    "11111111-1111-4111-8111-111111111111",
		Digest:        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		Config: &protocol.MonitoringConfig{
			Intervals:            protocol.DefaultMonitoringIntervals(),
			EnabledCollectors:    []string{protocol.CollectorCPU, protocol.CollectorMemory},
			MonitoredServices:    []string{"ssh.service"},
			AccountingInterfaces: []string{"eth0"},
		},
	}
	messages["config_applied.json"] = protocol.ConfigAppliedMessage{
		Type:                "config_applied",
		Seq:                 12,
		BootID:              bootID,
		SessionID:           sessionID,
		SchemaVersion:       protocol.MonitoringConfigSchemaVersion,
		Revision:            3,
		Generation:          monitoringConfig.Generation,
		Digest:              monitoringConfig.Digest,
		AppliedAt:           now,
		Status:              "applied",
		ReasonCode:          "applied",
		Limitations:         []protocol.ConfigLimitation{},
		EffectiveConfig:     monitoringConfig.Config,
		SupportedCollectors: []string{protocol.CollectorCPU, protocol.CollectorMemory},
		ActiveCollectors:    []string{protocol.CollectorCPU},
	}
	messages["config_applied_limited.json"] = protocol.ConfigAppliedMessage{
		Type:                "config_applied",
		Seq:                 13,
		BootID:              bootID,
		SessionID:           sessionID,
		SchemaVersion:       protocol.MonitoringConfigSchemaVersion,
		Revision:            4,
		Generation:          monitoringConfig.Generation,
		Digest:              monitoringConfig.Digest,
		AppliedAt:           now,
		Status:              "limited",
		ReasonCode:          "local_restriction",
		Limitations:         []protocol.ConfigLimitation{{Code: "collector_blocked_by_local_restriction", Collector: protocol.CollectorDocker}},
		EffectiveConfig:     monitoringConfig.Config,
		SupportedCollectors: []string{protocol.CollectorCPU, protocol.CollectorMemory, protocol.CollectorDocker},
		ActiveCollectors:    []string{protocol.CollectorCPU},
	}
	messages["config_applied_rejected.json"] = protocol.ConfigAppliedMessage{
		Type:          "config_applied",
		Seq:           14,
		BootID:        bootID,
		SessionID:     sessionID,
		SchemaVersion: protocol.MonitoringConfigSchemaVersion,
		Revision:      5,
		Generation:    monitoringConfig.Generation,
		Digest:        monitoringConfig.Digest,
		AppliedAt:     now,
		Status:        "rejected",
		ReasonCode:    "stale_revision",
	}
	for name, message := range messages {
		data, err := protocol.Marshal(message)
		if err != nil {
			t.Fatalf("marshal %s: %v", name, err)
		}
		if err := os.WriteFile(filepath.Join(agentDir, name), append(data, '\n'), 0o644); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}
	catalogData, err := protocol.Marshal(protocol.SnapshotCatalog())
	if err != nil {
		t.Fatalf("marshal catalog: %v", err)
	}
	if err := os.WriteFile(filepath.Join(out, "agent-configuration-catalog.json"), append(catalogData, '\n'), 0o644); err != nil {
		t.Fatalf("write catalog: %v", err)
	}

	enrollment := protocol.EnrollmentRequest{
		Token:           "enr_example_token",
		Hostname:        "example-host",
		OS:              "linux",
		OSVersion:       "12",
		Kernel:          "6.1.0-18-amd64",
		Arch:            "amd64",
		AgentVersion:    "0.6.0",
		ProtocolVersion: protocol.ProtocolVersion,
		BootID:          s(bootID),
	}
	data, err := protocol.Marshal(enrollment)
	if err != nil {
		t.Fatalf("marshal enrollment request: %v", err)
	}
	if err := os.WriteFile(filepath.Join(httpDir, "enrollment_request.json"), append(data, '\n'), 0o644); err != nil {
		t.Fatalf("write enrollment request: %v", err)
	}

	serverDir := os.Getenv("CONTRACT_SERVER_DIR")
	if serverDir == "" {
		return
	}
	entries, err := os.ReadDir(serverDir)
	if err != nil {
		t.Fatalf("read server fixtures: %v", err)
	}
	for _, entry := range entries {
		if entry.IsDir() || filepath.Ext(entry.Name()) != ".json" {
			continue
		}
		payload, err := os.ReadFile(filepath.Join(serverDir, entry.Name()))
		if err != nil {
			t.Fatalf("read %s: %v", entry.Name(), err)
		}
		if _, err := protocol.ParseServerMessage(payload); err != nil {
			t.Errorf("Go rejected server fixture %s: %v\n%s", entry.Name(), err, payload)
		}
	}
}

// TestServerFixturesRejectUnknownMessages keeps the contract suite honest: a
// message the Go agent does not understand must not be silently accepted.
func TestServerFixturesRejectUnknownMessages(t *testing.T) {
	var message protocol.ServerHello
	if err := json.Unmarshal([]byte(`{"type":"hello_ok","protocolVersion":1,"serverTime":1,"machineId":"machine-0001","config":{}}`), &message); err != nil {
		t.Fatalf("decode hello_ok: %v", err)
	}
	if _, err := protocol.ParseServerMessage([]byte(`{"type":"server_extension"}`)); err == nil {
		t.Fatal("unknown server message was accepted")
	}
}

// TestDecodeTypeScriptServerMessages consumes messages serialized by the Bun
// server's own constructors and encoder. It asserts decoded field values, not
// just that JSON happened to parse.
func TestDecodeTypeScriptServerMessages(t *testing.T) {
	dir := os.Getenv("CONTRACT_TS_OUT")
	if dir == "" {
		t.Skip("CONTRACT_TS_OUT is not set")
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("read TypeScript server fixtures: %v", err)
	}
	if len(entries) < 14 {
		t.Fatalf("expected representative server messages, found %d", len(entries))
	}
	seen := map[string]bool{}
	for _, entry := range entries {
		if entry.IsDir() || filepath.Ext(entry.Name()) != ".json" {
			continue
		}
		name := entry.Name()
		seen[name] = true
		payload, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		value, err := protocol.ParseServerMessage(payload)
		if err != nil {
			t.Errorf("Go rejected TypeScript message %s: %v\n%s", name, err, payload)
			continue
		}
		switch name {
		case "hello_ok.json":
			hello := value.(*protocol.ServerHello)
			if hello.ProtocolVersion != 1 || hello.MachineID != "machine-0001" {
				t.Errorf("hello identity = %+v", hello)
			}
			if hello.Config.Intervals["cpu"] != 5000 || hello.Config.Intervals["heartbeat"] != 10000 {
				t.Errorf("hello intervals = %#v", hello.Config.Intervals)
			}
			if hello.Config.EnabledCollectors == nil || len(*hello.Config.EnabledCollectors) != 0 {
				t.Errorf("hello empty collector list was not preserved: %#v", hello.Config.EnabledCollectors)
			}
			if hello.Config.DockerEnabled == nil || *hello.Config.DockerEnabled {
				t.Errorf("hello dockerEnabled = %#v", hello.Config.DockerEnabled)
			}
			if hello.Config.UpdatesEnabled == nil || !*hello.Config.UpdatesEnabled {
				t.Errorf("hello updatesEnabled = %#v", hello.Config.UpdatesEnabled)
			}
		case "ack.json":
			ack := value.(*protocol.ServerAck)
			if ack.AckSeq != 42 || ack.ServerTime != 1767225600000 {
				t.Errorf("ack = %+v", ack)
			}
		case "config.json":
			config := value.(*protocol.ServerConfig).Config
			if config.Intervals["memory"] != 15000 {
				t.Errorf("config intervals = %#v", config.Intervals)
			}
			if config.DockerEnabled == nil || !*config.DockerEnabled {
				t.Errorf("config dockerEnabled = %#v", config.DockerEnabled)
			}
			if config.UpdatesEnabled == nil || *config.UpdatesEnabled {
				t.Errorf("config updatesEnabled = %#v", config.UpdatesEnabled)
			}
			if config.MonitoredServices == nil || len(*config.MonitoredServices) != 0 {
				t.Errorf("explicit empty services were not preserved: %#v", config.MonitoredServices)
			}
		case "hello_ok_monitoring_config.json":
			hello := value.(*protocol.ServerHello)
			if hello.MonitoringConfig == nil || hello.MonitoringConfig.Mode != "managed" || hello.MonitoringConfig.Revision != 7 || hello.MonitoringConfig.Config == nil {
				t.Errorf("hello monitoring config = %#v", hello.MonitoringConfig)
			}
			if hello.MonitoringConfig.Config.Intervals[protocol.CollectorCPU] != 5000 {
				t.Errorf("hello monitoring intervals = %#v", hello.MonitoringConfig.Config.Intervals)
			}
		case "config_monitoring_config.json":
			message := value.(*protocol.ServerConfig)
			if message.MonitoringConfig == nil || message.MonitoringConfig.Mode != "managed" || message.MonitoringConfig.Revision != 8 || message.MonitoringConfig.Config == nil || len(message.MonitoringConfig.Config.EnabledCollectors) != 2 {
				t.Errorf("config monitoring snapshot = %#v", message.MonitoringConfig)
			}
		case "config_monitoring_config_local.json":
			message := value.(*protocol.ServerConfig)
			if message.MonitoringConfig == nil || message.MonitoringConfig.Mode != "local" || message.MonitoringConfig.Config != nil || message.MonitoringConfig.Revision != 9 {
				t.Errorf("local monitoring snapshot = %#v", message.MonitoringConfig)
			}
		case "error.json":
			message := value.(*protocol.ServerError)
			if message.Code != "rate_limited" || message.Fatal {
				t.Errorf("error = %+v", message)
			}
		case "revoked.json":
			if value.(*protocol.ServerRevoked).Reason != "credential rotated" {
				t.Errorf("revoked = %+v", value)
			}
		case "latency_plan.json":
			plan := value.(*protocol.LatencyPlan)
			if plan.Revision != "latency-0001" || len(plan.Targets) != 2 {
				t.Fatalf("latency plan = %+v", plan)
			}
			if plan.Targets[0].Port != nil || plan.Targets[0].TargetMachineID != "machine-0002" {
				t.Errorf("ICMP target = %+v", plan.Targets[0])
			}
			if plan.Targets[1].Port == nil || *plan.Targets[1].Port != 443 {
				t.Errorf("TCP target = %+v", plan.Targets[1])
			}
		default:
			command := value.(*protocol.AgentCommand)
			switch name {
			case "command_speedtest_start.json":
				if command.Command != "speedtest_start" || command.Payload["testId"] != "speedtest-0001" {
					t.Errorf("speedtest start = %+v", command)
				}
				candidates, ok := command.Payload["candidates"].([]any)
				if !ok || len(candidates) != 1 {
					t.Fatalf("speedtest candidates = %#v", command.Payload["candidates"])
				}
				candidate := candidates[0].(map[string]any)
				ports := candidate["ports"].([]any)
				if len(ports) != 2 || ports[0] != float64(5201) {
					t.Errorf("speedtest ports = %#v", ports)
				}
			case "command_speedtest_cancel.json":
				if command.Command != "speedtest_cancel" {
					t.Errorf("cancel command = %+v", command)
				}
			case "command_speedtest_probe.json":
				ports := command.Payload["ports"].([]any)
				if command.Command != "speedtest_probe" || len(ports) != 2 || ports[1] != float64(5202) {
					t.Errorf("probe command = %+v", command)
				}
			case "command_self_uninstall.json":
				if command.Command != "self_uninstall" || command.Payload["requestedBy"] != "user-0001" {
					t.Errorf("self_uninstall command = %+v", command)
				}
			case "command_refresh_inventory.json", "command_refresh_collectors.json",
				"command_refresh_services.json", "command_refresh_containers.json",
				"command_refresh_updates.json", "command_latency_refresh.json":
				if command.Payload == nil {
					t.Errorf("empty command payload became nil: %+v", command)
				}
			default:
				t.Errorf("unexpected TypeScript server message %s", name)
			}
		}
	}
	for _, name := range []string{"hello_ok.json", "ack.json", "config.json", "error.json", "revoked.json", "latency_plan.json"} {
		if !seen[name] {
			t.Errorf("missing TypeScript server message %s", name)
		}
	}
}
