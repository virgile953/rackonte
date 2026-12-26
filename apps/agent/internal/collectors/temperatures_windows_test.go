//go:build windows

package collectors

import (
	"context"
	"errors"
	"testing"
)

func TestWindowsTemperaturesAbsentProviderIsMissingDependency(t *testing.T) {
	originalFind := windowsFindTemperatureCLI
	originalRun := windowsRunTemperatureCLI
	t.Cleanup(func() {
		windowsFindTemperatureCLI = originalFind
		windowsRunTemperatureCLI = originalRun
	})
	windowsFindTemperatureCLI = func() (string, error) { return `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`, nil }
	windowsRunTemperatureCLI = func(context.Context, string) ([]byte, error) {
		return []byte(`{"provider":"librehardwaremonitor","available":false,"sensors":[]}`), nil
	}
	set := &Set{}
	samples, err := set.Temperatures()
	if err == nil {
		t.Fatalf("expected unavailable provider error, samples=%+v", samples)
	}
	if reason, ok := UnavailableReason(err); !ok || reason != "missing-dependency" {
		t.Fatalf("reason = %q ok=%v err=%v", reason, ok, err)
	}
	if !errors.Is(err, ErrNoTemperatureProvider) {
		t.Fatalf("sentinel missing: %v", err)
	}
}

func TestWindowsTemperaturesProviderQueryErrorIsTemporary(t *testing.T) {
	originalFind := windowsFindTemperatureCLI
	originalRun := windowsRunTemperatureCLI
	t.Cleanup(func() {
		windowsFindTemperatureCLI = originalFind
		windowsRunTemperatureCLI = originalRun
	})
	windowsFindTemperatureCLI = func() (string, error) { return `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`, nil }
	windowsRunTemperatureCLI = func(context.Context, string) ([]byte, error) {
		return []byte(`{"provider":"librehardwaremonitor","available":false,"errorKind":"failed","error":"The RPC server is unavailable","sensors":[]}`), nil
	}
	set := &Set{}
	_, err := set.Temperatures()
	if err == nil {
		t.Fatal("expected error")
	}
	if reason, ok := UnavailableReason(err); !ok || reason != "temporarily-unavailable" {
		t.Fatalf("reason = %q ok=%v err=%v", reason, ok, err)
	}
	if !errors.Is(err, ErrTemperatureUnavailable) {
		t.Fatalf("sentinel missing: %v", err)
	}
}

func TestWindowsTemperaturesProviderAccessDenied(t *testing.T) {
	originalFind := windowsFindTemperatureCLI
	originalRun := windowsRunTemperatureCLI
	t.Cleanup(func() {
		windowsFindTemperatureCLI = originalFind
		windowsRunTemperatureCLI = originalRun
	})
	windowsFindTemperatureCLI = func() (string, error) { return `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`, nil }
	windowsRunTemperatureCLI = func(context.Context, string) ([]byte, error) {
		return []byte(`{"provider":"librehardwaremonitor","available":false,"error":"Access is denied. (0x80070005)","sensors":[]}`), nil
	}
	set := &Set{}
	_, err := set.Temperatures()
	if err == nil {
		t.Fatal("expected error")
	}
	if reason, ok := UnavailableReason(err); !ok || reason != "permission-denied" {
		t.Fatalf("reason = %q ok=%v err=%v", reason, ok, err)
	}
	if !errors.Is(err, ErrTemperatureAccessDenied) {
		t.Fatalf("sentinel missing: %v", err)
	}
	// Localized exception text still classifies via the structured kind.
	windowsRunTemperatureCLI = func(context.Context, string) ([]byte, error) {
		return []byte(`{"provider":"librehardwaremonitor","available":false,"errorKind":"permission-denied","error":"Acces refuse","sensors":[]}`), nil
	}
	if _, err := set.Temperatures(); err == nil {
		t.Fatal("expected error")
	} else if reason, ok := UnavailableReason(err); !ok || reason != "permission-denied" {
		t.Fatalf("structured kind reason = %q ok=%v err=%v", reason, ok, err)
	}
}

func TestWindowsTemperaturesSuccessAndNoUsableSensors(t *testing.T) {
	originalFind := windowsFindTemperatureCLI
	originalRun := windowsRunTemperatureCLI
	t.Cleanup(func() {
		windowsFindTemperatureCLI = originalFind
		windowsRunTemperatureCLI = originalRun
	})
	windowsFindTemperatureCLI = func() (string, error) { return `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`, nil }
	windowsRunTemperatureCLI = func(context.Context, string) ([]byte, error) {
		return []byte(`{"provider":"librehardwaremonitor","available":true,"sensors":[{"sensor":"/intelcpu/0/temperature/0","label":"CPU Package","sensorType":"Temperature","celsius":55.5}]}`), nil
	}
	set := &Set{}
	samples, err := set.Temperatures()
	if err != nil {
		t.Fatal(err)
	}
	if len(samples) != 1 || samples[0].Celsius != 55.5 {
		t.Fatalf("samples = %+v", samples)
	}
	windowsRunTemperatureCLI = func(context.Context, string) ([]byte, error) {
		return []byte(`{"provider":"librehardwaremonitor","available":true,"sensors":[]}`), nil
	}
	if _, err := set.Temperatures(); err == nil {
		t.Fatal("expected missing dependency when provider has no usable sensors")
	} else if reason, ok := UnavailableReason(err); !ok || reason != "missing-dependency" {
		t.Fatalf("reason = %q ok=%v err=%v", reason, ok, err)
	}
}

func TestWindowsTemperaturesMissingPowerShellIsDependencyMissing(t *testing.T) {
	originalFind := windowsFindTemperatureCLI
	t.Cleanup(func() { windowsFindTemperatureCLI = originalFind })
	windowsFindTemperatureCLI = func() (string, error) { return "", errors.New("powershell.exe not found") }
	set := &Set{}
	if _, err := set.Temperatures(); err == nil {
		t.Fatal("expected error")
	} else if reason, ok := UnavailableReason(err); !ok || reason != "missing-dependency" {
		t.Fatalf("reason = %q ok=%v err=%v", reason, ok, err)
	}
}

func TestWindowsTemperaturesCanceledContext(t *testing.T) {
	originalFind := windowsFindTemperatureCLI
	originalRun := windowsRunTemperatureCLI
	t.Cleanup(func() {
		windowsFindTemperatureCLI = originalFind
		windowsRunTemperatureCLI = originalRun
	})
	windowsFindTemperatureCLI = func() (string, error) { return `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`, nil }
	windowsRunTemperatureCLI = func(context.Context, string) ([]byte, error) { return nil, context.Canceled }
	if _, err := collectWindowsTemperatures(context.Background()); !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v", err)
	}
}
