package main

import (
	"errors"
	"strings"
	"testing"

	"github.com/virgile953/rackonte/apps/agent/internal/platform"
	"github.com/virgile953/rackonte/apps/agent/internal/updater"
)

func TestParseCLILocalSystemFallbackRequiresExplicitFlag(t *testing.T) {
	options, err := parseCLI([]string{"service", "install", "--config", "/tmp/agent.json"})
	if err != nil {
		t.Fatal(err)
	}
	if options.allowLocalSystemFallback {
		t.Fatal("LocalSystem fallback must default to false")
	}
	options, err = parseCLI([]string{"service", "install", allowLocalSystemFallbackFlag, "--config", "/tmp/agent.json"})
	if err != nil {
		t.Fatal(err)
	}
	if !options.allowLocalSystemFallback {
		t.Fatal("explicit opt-in flag was not parsed")
	}
	if code := run([]string{"service", "stop", allowLocalSystemFallbackFlag}); code != 2 {
		t.Fatalf("fallback flag with non-install action exit = %d, want 2", code)
	}
}

func TestServiceAccountWarningSurfacesPrivilegedFallback(t *testing.T) {
	if warning := serviceAccountWarning(platform.ServiceAccountName); warning != "" {
		t.Fatalf("least-privilege virtual account should not warn: %q", warning)
	}
	if warning := serviceAccountWarning(""); warning != "" {
		t.Fatalf("empty/unknown account should not fabricate warning: %q", warning)
	}
	for _, account := range []string{"LocalSystem", "NT AUTHORITY\\SYSTEM"} {
		warning := serviceAccountWarning(account)
		for _, want := range []string{"LocalSystem", "least-privilege", platform.ServiceAccountName, allowLocalSystemFallbackFlag} {
			if !strings.Contains(warning, want) {
				t.Fatalf("warning for %q missing %q: %s", account, want, warning)
			}
		}
	}
	other := serviceAccountWarning("NT SERVICE\\SomethingElse")
	if !strings.Contains(other, "expected the least-privilege virtual service account") {
		t.Fatalf("unexpected non-virtual account warning: %s", other)
	}
}

func TestCanFallbackToLocalSystemRequiresExplicitOptIn(t *testing.T) {
	virtual := platform.ServiceAccountName
	cases := []struct {
		account string
		allow   bool
		unsup   bool
		want    bool
	}{
		{virtual, false, true, false},
		{virtual, true, false, false},
		{virtual, true, true, true},
		{platform.HelperServiceAccountName, true, true, false},
		{"NT SERVICE\\OtherVirtual", true, true, false},
	}
	for _, tc := range cases {
		if got := canFallbackToLocalSystem(tc.account, tc.allow, tc.unsup); got != tc.want {
			t.Errorf("canFallbackToLocalSystem(%q, %v, %v) = %v, want %v", tc.account, tc.allow, tc.unsup, got, tc.want)
		}
	}
	err := virtualAccountFallbackError(platform.ServiceName, errors.New("service account not found"))
	for _, want := range []string{
		platform.ServiceName, platform.ServiceAccountName, "Installation stopped instead of silently granting LocalSystem",
		allowLocalSystemFallbackFlag, installerFallbackSwitchName, "service account not found",
	} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("fallback diagnostic missing %q: %s", want, err.Error())
		}
	}
}

func TestInternalRemoteUninstallRequestValidation(t *testing.T) {
	if present, valid := internalRemoteUninstallRequest([]string{updater.RemoteUninstallHelperFlag}); !present || !valid {
		t.Fatalf("exact internal remote uninstall flag rejected: present=%v valid=%v", present, valid)
	}
	for _, args := range [][]string{
		{updater.RemoteUninstallHelperFlag, "--purge"},
		{"service", updater.RemoteUninstallHelperFlag},
		{updater.RemoteUninstallHelperFlag, `C:\arbitrary.exe`},
	} {
		if present, valid := internalRemoteUninstallRequest(args); !present || valid {
			t.Fatalf("malformed internal helper arguments accepted: %v", args)
		}
	}
}

func TestBuildServiceSDDLRestrictsPrivilegedControl(t *testing.T) {
	sddl := buildServiceSDDL("S-1-5-80-123-456-789-10-11")
	if !strings.HasPrefix(sddl, "D:P") {
		t.Fatalf("service DACL must be protected: %s", sddl)
	}
	for _, want := range []string{
		"(A;;GA;;;SY)", "(A;;GA;;;BA)",
		"(A;;CCLCSWLOCRRC;;;AU)", "(A;;CCLCSWLOCRRC;;;S-1-5-80-123-456-789-10-11)",
	} {
		if !strings.Contains(sddl, want) {
			t.Errorf("service SDDL missing %q: %s", want, sddl)
		}
	}
	if strings.Contains(sddl, "(A;;GA;;;AU)") || strings.Contains(sddl, ";;;WD)") {
		t.Fatalf("service SDDL grants broad control: %s", sddl)
	}
	withoutAgent := buildServiceSDDL("not-a-sid")
	if strings.Contains(withoutAgent, "not-a-sid") || strings.Contains(withoutAgent, "S-1-5-80") {
		t.Fatalf("invalid agent SID was embedded: %s", withoutAgent)
	}
	if validSIDString("S-1-5-80;GA") || validSIDString("S-1-5-80-abc") || validSIDString("X-1-5-1") {
		t.Fatal("invalid SID accepted")
	}
}
