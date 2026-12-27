//go:build windows

package collectors

import (
	"context"
	"errors"
	"testing"

	"golang.org/x/sys/windows"
)

func TestWindowsServicesUsesInjectableSCMEnumeration(t *testing.T) {
	original := enumerateWindowsServices
	t.Cleanup(func() { enumerateWindowsServices = original })
	called := false
	enumerateWindowsServices = func(ctx context.Context) ([]windowsServiceRecord, error) {
		called = true
		return []windowsServiceRecord{
			{Name: "RackonteAgent", DisplayName: "Rackonte Agent", State: scmServiceRunning, StartType: scmStartAutomatic, StartTypeKnown: true, PID: 77},
			{Name: "BrokenSvc", DisplayName: "Broken", State: scmServiceStopped, Win32ExitCode: scmErrorServiceSpecificError, ServiceSpecificExitCode: 9},
		}, nil
	}
	set := &Set{}
	services, err := set.Services(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if !called || len(services) != 2 {
		t.Fatalf("services = %+v", services)
	}
	if services[0].Name != "BrokenSvc" || !services[0].Failed {
		t.Fatalf("first service = %+v", services[0])
	}
	if services[1].Name != "RackonteAgent" || services[1].ActiveState != "running" || services[1].SubState != "pid:77" || services[1].UnitFileState == nil || *services[1].UnitFileState != "automatic" {
		t.Fatalf("agent service = %+v", services[1])
	}
}

func TestWindowsServicesAccessDeniedClassification(t *testing.T) {
	original := enumerateWindowsServices
	t.Cleanup(func() { enumerateWindowsServices = original })
	enumerateWindowsServices = func(ctx context.Context) ([]windowsServiceRecord, error) {
		return nil, windows.ERROR_ACCESS_DENIED
	}
	set := &Set{}
	_, err := set.Services(context.Background(), nil)
	if err == nil {
		t.Fatal("expected error")
	}
	if reason, ok := UnavailableReason(err); !ok || reason != "permission-denied" {
		t.Fatalf("reason = %q ok=%v err=%v", reason, ok, err)
	}
}

func TestWindowsServicesCanceledContext(t *testing.T) {
	original := enumerateWindowsServices
	t.Cleanup(func() { enumerateWindowsServices = original })
	enumerateWindowsServices = func(ctx context.Context) ([]windowsServiceRecord, error) {
		return nil, errors.New("should not be called")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	set := &Set{}
	if _, err := set.Services(ctx, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v", err)
	}
}
