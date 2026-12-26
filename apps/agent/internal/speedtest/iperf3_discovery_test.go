package speedtest

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestFindRegularExecutableHandlesSpacesUnicodeAndRelativeDirs(t *testing.T) {
	previousVerify := verifyDiscoveredExecutable
	t.Cleanup(func() { verifyDiscoveredExecutable = previousVerify })
	verifyDiscoveredExecutable = func(string) error { return nil }

	base := t.TempDir()
	trusted := filepath.Join(base, "dir with space", "ipërf")
	if err := os.MkdirAll(trusted, 0o755); err != nil {
		t.Fatal(err)
	}
	executablePath := filepath.Join(trusted, "iperf3.exe")
	if err := os.WriteFile(executablePath, []byte("fake"), 0o755); err != nil {
		t.Fatal(err)
	}
	directoryNamedExe := filepath.Join(base, "dir named exe")
	if err := os.MkdirAll(filepath.Join(directoryNamedExe, "iperf3.exe"), 0o755); err != nil {
		t.Fatal(err)
	}
	if found := findRegularExecutable([]string{"", ".", "relative/dir", directoryNamedExe, trusted}, []string{"iperf3.exe"}); found != executablePath {
		t.Fatalf("found = %q, want %q", found, executablePath)
	}
	if found := findRegularExecutable([]string{"relative/dir", directoryNamedExe}, []string{"iperf3.exe"}); found != "" {
		t.Fatalf("unexpected match: %q", found)
	}
	if found := findRegularExecutable([]string{filepath.Join(base, "missing")}, []string{"iperf3.exe"}); found != "" {
		t.Fatalf("unexpected match: %q", found)
	}

	verifyDiscoveredExecutable = func(string) error { return errors.New("untrusted executable ACL") }
	if found := findRegularExecutable([]string{trusted}, []string{"iperf3.exe"}); found != "" {
		t.Fatalf("untrusted executable must be skipped: %q", found)
	}
}

func TestExecutableSearchDirsSkipsRelativeAndQuotedPaths(t *testing.T) {
	trusted := t.TempDir()
	other := t.TempDir()
	pathEnv := strings.Join([]string{
		"",
		".",
		"relative/bin",
		`"` + trusted + `"`,
		trusted,
		other,
	}, string(os.PathListSeparator))
	dirs := executableSearchDirs(pathEnv, string(os.PathListSeparator))
	if len(dirs) != 2 || dirs[0] != trusted || dirs[1] != other {
		t.Fatalf("dirs = %#v", dirs)
	}
}

func TestWindowsExecutableNames(t *testing.T) {
	names := windowsExecutableNames("iperf3")
	if len(names) != 2 || names[0] != "iperf3.exe" || names[1] != "iperf3" {
		t.Fatalf("names = %#v", names)
	}
	explicit := windowsExecutableNames(` "iperf3.exe" `)
	if len(explicit) != 1 || explicit[0] != "iperf3.exe" {
		t.Fatalf("explicit names = %#v", explicit)
	}
	if fallback := windowsExecutableNames("   "); len(fallback) != 1 || fallback[0] != "iperf3.exe" {
		t.Fatalf("fallback names = %#v", fallback)
	}
}

func TestWindowsMissingIperf3FailureIsActionable(t *testing.T) {
	for _, detail := range []string{"", "iperf3.exe not found in PATH or trusted install directories"} {
		failure := windowsMissingIperf3Failure(detail)
		if failure.Code != CodeIperf3NotInstalled {
			t.Fatalf("code = %s", failure.Code)
		}
		lower := strings.ToLower(failure.Detail)
		for _, expected := range []string{"not installed", "install iperf3 for windows", "administrator", `c:\program files\iperf3\iperf3.exe`} {
			if !strings.Contains(lower, strings.ToLower(expected)) {
				t.Fatalf("detail %q missing %q", failure.Detail, expected)
			}
		}
		if strings.Contains(lower, "apt") {
			t.Fatalf("windows detail must not suggest apt: %q", failure.Detail)
		}
		if utf8.RuneCountInString(failure.Detail) > iperf3ErrorLimit+1 {
			t.Fatalf("detail unexpectedly long: %d", utf8.RuneCountInString(failure.Detail))
		}
		if classified := ClassifyIperf3Error(failure.Detail, nil); classified.Code != CodeIperf3NotInstalled {
			t.Fatalf("classified code = %s", classified.Code)
		}
	}
}

func TestIperf3EnvironmentStripsLocaleCaseInsensitive(t *testing.T) {
	t.Setenv("lc_all", "fr_FR.UTF-8")
	t.Setenv("Lang", "fr_FR.UTF-8")
	t.Setenv("LC_NUMERIC", "fr_FR.UTF-8")
	t.Setenv("RACKONTE_IPERF_TEST_ENV", "kept")
	environment := iperf3Environment()
	hasCustom := false
	hasC := false
	for _, entry := range environment {
		upper := strings.ToUpper(entry)
		if strings.HasPrefix(upper, "LC_ALL=") ||
			strings.HasPrefix(upper, "LC_NUMERIC=") ||
			strings.HasPrefix(upper, "LANG=") {
			if entry != "LC_ALL=C" {
				t.Fatalf("locale entry not stripped: %q", entry)
			}
			hasC = true
		}
		if entry == "RACKONTE_IPERF_TEST_ENV=kept" {
			hasCustom = true
		}
	}
	if !hasC {
		t.Fatal("LC_ALL=C missing")
	}
	if !hasCustom {
		t.Fatal("unrelated environment variable lost")
	}
}
