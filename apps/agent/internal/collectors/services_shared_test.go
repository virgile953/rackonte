package collectors

import (
	"fmt"
	"testing"
)

func TestWindowsServiceStateAndStartupMapping(t *testing.T) {
	states := map[uint32]string{
		scmServiceStopped:         "stopped",
		scmServiceStartPending:    "start-pending",
		scmServiceStopPending:     "stop-pending",
		scmServiceRunning:         "running",
		scmServiceContinuePending: "continue-pending",
		scmServicePausePending:    "pause-pending",
		scmServicePaused:          "paused",
		99:                        "other",
	}
	for input, expected := range states {
		if actual := mapWindowsServiceState(input); actual != expected {
			t.Fatalf("state %d = %q, want %q", input, actual, expected)
		}
	}
	startTypes := map[uint32]string{
		scmStartBoot:      "boot",
		scmStartSystem:    "system",
		scmStartAutomatic: "automatic",
		scmStartManual:    "manual",
		scmStartDisabled:  "disabled",
	}
	for input, expected := range startTypes {
		value := mapWindowsServiceStartType(input, true)
		if value == nil || *value != expected {
			t.Fatalf("start type %d = %v, want %q", input, value, expected)
		}
	}
	if mapWindowsServiceStartType(scmStartAutomatic, false) != nil {
		t.Fatal("unknown startup config should be nil")
	}
	if mapWindowsServiceStartType(999, true) != nil {
		t.Fatal("unrecognized startup type should be nil")
	}
}

func TestWindowsServiceFailureMapping(t *testing.T) {
	tests := []struct {
		name                    string
		state                   uint32
		win32ExitCode           uint32
		serviceSpecificExitCode uint32
		want                    bool
	}{
		{name: "running", state: scmServiceRunning, win32ExitCode: 1, serviceSpecificExitCode: 1, want: false},
		{name: "start pending", state: scmServiceStartPending, win32ExitCode: 1, serviceSpecificExitCode: 1, want: false},
		{name: "continue pending", state: scmServiceContinuePending, win32ExitCode: 1, serviceSpecificExitCode: 1, want: false},
		{name: "stopped clean", state: scmServiceStopped, win32ExitCode: 0, serviceSpecificExitCode: 0, want: false},
		{name: "stopped service not active", state: scmServiceStopped, win32ExitCode: scmErrorServiceNotActive, serviceSpecificExitCode: 0, want: false},
		{name: "stopped disabled", state: scmServiceStopped, win32ExitCode: scmErrorServiceDisabled, serviceSpecificExitCode: 0, want: false},
		{name: "stopped never started", state: scmServiceStopped, win32ExitCode: scmErrorServiceNeverStarted, serviceSpecificExitCode: 0, want: false},
		{name: "never started ignores unrelated specific code", state: scmServiceStopped, win32ExitCode: scmErrorServiceNeverStarted, serviceSpecificExitCode: 42, want: false},
		{name: "disabled ignores unrelated specific code", state: scmServiceStopped, win32ExitCode: scmErrorServiceDisabled, serviceSpecificExitCode: 42, want: false},
		{name: "service specific error", state: scmServiceStopped, win32ExitCode: scmErrorServiceSpecificError, serviceSpecificExitCode: 42, want: true},
		{name: "service specific error without specific code", state: scmServiceStopped, win32ExitCode: scmErrorServiceSpecificError, serviceSpecificExitCode: 0, want: false},
		{name: "ordinary exit code", state: scmServiceStopped, win32ExitCode: 1, serviceSpecificExitCode: 0, want: true},
		{name: "ordinary exit code ignores specific code", state: scmServiceStopped, win32ExitCode: 5, serviceSpecificExitCode: 42, want: true},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := windowsServiceFailed(test.state, test.win32ExitCode, test.serviceSpecificExitCode); got != test.want {
				t.Fatalf("windowsServiceFailed(%d, %d, %d) = %v, want %v", test.state, test.win32ExitCode, test.serviceSpecificExitCode, got, test.want)
			}
		})
	}
}

func TestMapWindowsServiceFields(t *testing.T) {
	service := mapWindowsService(windowsServiceRecord{
		Name:                    "RackonteAgent",
		DisplayName:             "Rackonte Agent",
		Description:             "Rackonte infrastructure monitoring agent",
		State:                   scmServiceRunning,
		StartType:               scmStartAutomatic,
		StartTypeKnown:          true,
		PID:                     1234,
		Win32ExitCode:           0,
		ServiceSpecificExitCode: 0,
	})
	if service.Name != "RackonteAgent" || service.LoadState != "loaded" || service.ActiveState != "running" || service.SubState != "pid:1234" {
		t.Fatalf("service = %+v", service)
	}
	if service.Description == nil || *service.Description != "Rackonte Agent - Rackonte infrastructure monitoring agent" {
		t.Fatalf("description = %v", service.Description)
	}
	if service.UnitFileState == nil || *service.UnitFileState != "automatic" {
		t.Fatalf("startup type = %v", service.UnitFileState)
	}
	if service.Failed || service.LastChangedAt != nil {
		t.Fatalf("service failure/change = %+v", service)
	}
	failed := mapWindowsService(windowsServiceRecord{
		Name:                    "BrokenSvc",
		DisplayName:             "Broken Service",
		State:                   scmServiceStopped,
		StartType:               scmStartManual,
		StartTypeKnown:          true,
		Win32ExitCode:           scmErrorServiceSpecificError,
		ServiceSpecificExitCode: 7,
	})
	if !failed.Failed || failed.SubState != "exit:1066:7" || failed.ActiveState != "stopped" {
		t.Fatalf("failed service = %+v", failed)
	}
	noConfig := mapWindowsService(windowsServiceRecord{Name: "NoConfig", State: scmServiceStopped})
	if noConfig.UnitFileState != nil || noConfig.Description != nil || noConfig.SubState != "stopped" || noConfig.Failed {
		t.Fatalf("no config service = %+v", noConfig)
	}
	neverStarted := mapWindowsService(windowsServiceRecord{
		Name:                    "wuauserv",
		DisplayName:             "Windows Update",
		State:                   scmServiceStopped,
		StartType:               scmStartManual,
		StartTypeKnown:          true,
		Win32ExitCode:           scmErrorServiceNeverStarted,
		ServiceSpecificExitCode: 0,
	})
	if neverStarted.Failed || neverStarted.ActiveState != "stopped" || neverStarted.SubState != "stopped" {
		t.Fatalf("never-started service = %+v", neverStarted)
	}
	if neverStarted.Name != "wuauserv" || neverStarted.UnitFileState == nil || *neverStarted.UnitFileState != "manual" {
		t.Fatalf("never-started inventory = %+v", neverStarted)
	}
}

func TestMapWindowsServicesDeterministicAndBounded(t *testing.T) {
	records := make([]windowsServiceRecord, 0, 530)
	for index := 520; index > 0; index-- {
		records = append(records, windowsServiceRecord{Name: fmt.Sprintf("svc%04d", index), State: scmServiceStopped})
	}
	records = append(records, windowsServiceRecord{Name: ""}, windowsServiceRecord{Name: "SVC0520", State: scmServiceRunning})
	services := mapWindowsServices(records)
	if len(services) != 512 {
		t.Fatalf("len = %d, want 512", len(services))
	}
	if services[0].Name != "svc0001" || services[511].Name != "svc0512" {
		t.Fatalf("order = %q .. %q", services[0].Name, services[511].Name)
	}
	for index := 1; index < len(services); index++ {
		if services[index-1].Name > services[index].Name {
			t.Fatalf("not sorted at %d: %q > %q", index, services[index-1].Name, services[index].Name)
		}
	}
	again := mapWindowsServices(records)
	for index := range services {
		if services[index].Name != again[index].Name {
			t.Fatalf("non-deterministic order at %d", index)
		}
	}
}
