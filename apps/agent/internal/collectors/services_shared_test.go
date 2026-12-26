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
	if windowsServiceFailed(scmServiceRunning, 1, 1) {
		t.Fatal("running service must not be failed")
	}
	if windowsServiceFailed(scmServiceStopped, 0, 0) {
		t.Fatal("clean stop must not be failed")
	}
	if windowsServiceFailed(scmServiceStopped, scmErrorServiceNotActive, 0) {
		t.Fatal("ERROR_SERVICE_NOT_ACTIVE must not be failed")
	}
	if windowsServiceFailed(scmServiceStopped, scmErrorServiceDisabled, 0) {
		t.Fatal("disabled service must not be failed")
	}
	if !windowsServiceFailed(scmServiceStopped, scmErrorServiceSpecific, 42) {
		t.Fatal("service-specific exit code should be failed")
	}
	if !windowsServiceFailed(scmServiceStopped, 1, 0) {
		t.Fatal("nonzero exit code should be failed")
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
		Win32ExitCode:           scmErrorServiceSpecific,
		ServiceSpecificExitCode: 7,
	})
	if !failed.Failed || failed.SubState != "exit:1066:7" || failed.ActiveState != "stopped" {
		t.Fatalf("failed service = %+v", failed)
	}
	noConfig := mapWindowsService(windowsServiceRecord{Name: "NoConfig", State: scmServiceStopped})
	if noConfig.UnitFileState != nil || noConfig.Description != nil || noConfig.SubState != "stopped" || noConfig.Failed {
		t.Fatalf("no config service = %+v", noConfig)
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
