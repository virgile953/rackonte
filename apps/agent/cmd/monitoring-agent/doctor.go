package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/buildinfo"
	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/enrollment"
	"github.com/virgile953/rackonte/apps/agent/internal/platform"
	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

const doctorConnectivityTimeout = 5 * time.Second

type doctorReport struct {
	AgentVersion string                 `json:"agentVersion"`
	Commit       string                 `json:"commit,omitempty"`
	Platform     string                 `json:"platform"`
	Arch         string                 `json:"arch"`
	OS           platform.HostInfo      `json:"os"`
	ConfigPath   string                 `json:"configPath"`
	ConfigValid  bool                   `json:"configValid"`
	ConfigError  string                 `json:"configError,omitempty"`
	ServerURL    string                 `json:"serverUrl,omitempty"`
	Service      platform.ServiceStatus `json:"service"`
	Helper       platform.ServiceStatus `json:"helperService"`
	Enrollment   doctorEnrollment       `json:"enrollment"`
	Connectivity doctorConnectivity     `json:"connectivity"`
	Collectors   []doctorCollector      `json:"collectors"`
	Executables  []doctorExecutable     `json:"executables"`
	Permissions  []doctorPermission     `json:"permissions"`
	Locations    doctorLocations        `json:"locations"`
	Warnings     []string               `json:"warnings,omitempty"`
}

type doctorEnrollment struct {
	Enrolled                 bool   `json:"enrolled"`
	MachineID                string `json:"machineId,omitempty"`
	CredentialConfigured     bool   `json:"credentialConfigured"`
	EnrollmentTokenPending   bool   `json:"enrollmentTokenPending"`
	RemoteManagementDisabled bool   `json:"remoteManagementDisabled"`
}

type doctorConnectivity struct {
	ServerURL               string `json:"serverUrl,omitempty"`
	Reachable               bool   `json:"reachable"`
	StatusCode              int    `json:"statusCode,omitempty"`
	TLSError                bool   `json:"tlsError,omitempty"`
	TLSVerificationDisabled bool   `json:"tlsVerificationDisabled,omitempty"`
	Error                   string `json:"error,omitempty"`
}

type doctorCollector struct {
	Key       string `json:"key"`
	Supported bool   `json:"supported"`
	Enabled   bool   `json:"enabled"`
	State     string `json:"state"`
	Detail    string `json:"detail,omitempty"`
}

type doctorExecutable struct {
	Name      string `json:"name"`
	Available bool   `json:"available"`
	Path      string `json:"path,omitempty"`
	Detail    string `json:"detail,omitempty"`
}

type doctorPermission struct {
	Check  string `json:"check"`
	Status string `json:"status"`
	Detail string `json:"detail,omitempty"`
}

type doctorLocations struct {
	Config        string `json:"config"`
	DataDir       string `json:"dataDir"`
	LogDir        string `json:"logDir"`
	StateDir      string `json:"stateDir"`
	UpdateDir     string `json:"updateDir"`
	InstallDir    string `json:"installDir"`
	InstallBinary string `json:"installBinary"`
}

func sanitizeServerURL(raw string) string {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return ""
	}
	parsed.User = nil
	parsed.RawQuery = ""
	parsed.Fragment = ""
	return parsed.String()
}

func buildDoctorReport(ctx context.Context, configPath string) doctorReport {
	host := platform.CurrentHostInfo()
	report := doctorReport{
		AgentVersion: buildinfo.Version,
		Commit:       buildinfo.Commit,
		Platform:     platform.Name(),
		Arch:         host.Arch,
		OS:           host,
		ConfigPath:   configPath,
		Locations: doctorLocations{
			Config:        configPath,
			DataDir:       platform.DefaultDataDir(),
			LogDir:        platform.LogDir(),
			StateDir:      platform.StateDir(),
			UpdateDir:     platform.UpdateDir(),
			InstallDir:    platform.InstallDir(),
			InstallBinary: platform.InstallBinaryPath(),
		},
	}

	if service, err := platform.QueryService(platform.ServiceName); err == nil {
		report.Service = service
	} else {
		report.Service = platform.ServiceStatus{Name: platform.ServiceName, State: "unknown", Detail: err.Error()}
	}
	if helper, err := platform.QueryService(platform.HelperServiceName); err == nil {
		report.Helper = helper
	} else {
		report.Helper = platform.ServiceStatus{Name: platform.HelperServiceName, State: "unknown", Detail: err.Error()}
	}
	if report.Service.Installed {
		if warning := serviceAccountWarning(report.Service.Account); warning != "" {
			report.Warnings = append(report.Warnings, warning)
		}
	}

	cfg, err := config.Load(configPath)
	if err != nil {
		report.ConfigValid = false
		report.ConfigError = err.Error()
		report.Enrollment = doctorEnrollment{}
		report.Connectivity = doctorConnectivity{Error: "configuration invalid; connectivity check skipped"}
		report.Collectors = summarizeCollectors(config.Defaults())
		report.Executables = probeExecutables("")
		report.Permissions = diagnosePermissions(configPath, config.Defaults(), false)
		return report
	}
	report.ConfigValid = true
	report.ServerURL = sanitizeServerURL(cfg.ServerURL)
	report.Locations.Config = configPath
	report.Locations.DataDir = cfg.DataDir
	report.Enrollment = doctorEnrollment{
		Enrolled:                 cfg.MachineID != "" && cfg.Credential != "",
		MachineID:                cfg.MachineID,
		CredentialConfigured:     cfg.Credential != "",
		EnrollmentTokenPending:   cfg.EnrollmentToken != "",
		RemoteManagementDisabled: cfg.LocalRestrictions != nil && cfg.LocalRestrictions.DisableRemoteManagement,
	}
	if cfg.AllowInsecureTLS {
		report.Warnings = append(report.Warnings, "allowInsecureTls is enabled; TLS certificate verification is disabled by local config")
	}
	report.Connectivity = probeConnectivity(ctx, cfg)
	report.Collectors = summarizeCollectors(cfg)
	report.Executables = probeExecutables(cfg.Iperf3Path)
	report.Permissions = diagnosePermissions(configPath, cfg, true)
	if !report.Enrollment.Enrolled && !report.Enrollment.EnrollmentTokenPending {
		report.Warnings = append(report.Warnings, "agent is not enrolled and has no enrollment token")
	}
	if report.Enrollment.EnrollmentTokenPending {
		report.Warnings = append(report.Warnings, "an enrollment token is saved locally and will be consumed on next start")
	}
	return report
}

func summarizeCollectors(cfg config.Config) []doctorCollector {
	supported := make(map[string]bool)
	for _, key := range platform.SupportedCollectors() {
		supported[key] = true
	}
	selected := func(key string) bool {
		if cfg.EnabledCollectors == nil {
			return true
		}
		for _, item := range cfg.EnabledCollectors {
			if item == key {
				return true
			}
		}
		return false
	}
	result := make([]doctorCollector, 0, len(protocol.CollectorKeys))
	for _, key := range protocol.CollectorKeys {
		entry := doctorCollector{Key: key, Supported: supported[key], Enabled: selected(key)}
		switch {
		case !entry.Supported:
			entry.State = "unsupported"
			entry.Enabled = false
			entry.Detail = "unsupported on " + platform.Name()
		case !entry.Enabled:
			entry.State = "disabled"
			entry.Detail = "disabled by configuration"
		case key == protocol.CollectorDocker && !cfg.DockerEnabled:
			entry.State = "disabled"
			entry.Enabled = false
			entry.Detail = "disabled by dockerEnabled=false"
		case key == protocol.CollectorUpdates && !cfg.UpdatesEnabled:
			entry.State = "disabled"
			entry.Enabled = false
			entry.Detail = "disabled by updatesEnabled=false"
		default:
			entry.State = "enabled"
		}
		result = append(result, entry)
	}
	return result
}

func probeExecutables(iperf3Path string) []doctorExecutable {
	var extraDocker, extraTailscale, extraIperf3 []string
	if platform.Name() == "windows" {
		extraDocker = []string{`C:\Program Files\Docker\Docker\resources\bin`}
		extraTailscale = []string{`C:\Program Files\Tailscale`, `C:\Program Files (x86)\Tailscale`}
		extraIperf3 = []string{`C:\Program Files\iperf3`}
	}
	names := []struct {
		name  string
		extra []string
	}{
		{"docker", extraDocker},
		{"tailscale", extraTailscale},
		{"iperf3", extraIperf3},
	}
	result := make([]doctorExecutable, 0, len(names))
	for _, item := range names {
		configured := ""
		if item.name == "iperf3" {
			configured = strings.TrimSpace(iperf3Path)
			if len(configured) >= 2 && strings.HasPrefix(configured, `"`) && strings.HasSuffix(configured, `"`) {
				configured = strings.TrimSpace(configured[1 : len(configured)-1])
			}
		}
		if configured != "" {
			path, err := platform.FindExecutable(configured, item.extra...)
			if err != nil {
				result = append(result, doctorExecutable{
					Name:      item.name,
					Available: false,
					Detail:    "configured iperf3Path not found or not executable: " + configured,
				})
				continue
			}
			result = append(result, doctorExecutable{Name: item.name, Available: true, Path: path})
			continue
		}
		path, err := platform.FindExecutable(item.name, item.extra...)
		if err != nil {
			result = append(result, doctorExecutable{Name: item.name, Available: false, Detail: "not found"})
			continue
		}
		result = append(result, doctorExecutable{Name: item.name, Available: true, Path: path})
	}
	return result
}

func diagnosePermissions(configPath string, cfg config.Config, configLoaded bool) []doctorPermission {
	var checks []doctorPermission
	if info, err := os.Stat(configPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			checks = append(checks, doctorPermission{Check: "config file", Status: "error", Detail: "not found"})
		} else {
			checks = append(checks, doctorPermission{Check: "config file", Status: "error", Detail: err.Error()})
		}
	} else {
		if err := platform.VerifyProtectedFile(configPath); err != nil {
			checks = append(checks, doctorPermission{Check: "config ACL", Status: "error", Detail: err.Error()})
		} else if platform.Name() != "windows" {
			if info.Mode().Perm()&0o077 != 0 {
				checks = append(checks, doctorPermission{
					Check:  "config permissions",
					Status: "warning",
					Detail: fmt.Sprintf("mode %o is accessible by group/others; expected 0600", info.Mode().Perm()),
				})
			} else {
				checks = append(checks, doctorPermission{Check: "config permissions", Status: "ok", Detail: fmt.Sprintf("mode %o", info.Mode().Perm())})
			}
		} else {
			checks = append(checks, doctorPermission{Check: "config ACL", Status: "ok", Detail: "protected restricted DACL"})
		}
	}
	dataDir := cfg.DataDir
	if strings.TrimSpace(dataDir) == "" {
		dataDir = platform.DefaultDataDir()
	}
	if info, err := os.Stat(dataDir); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			checks = append(checks, doctorPermission{Check: "data directory", Status: "warning", Detail: dataDir + " does not exist yet"})
		} else {
			checks = append(checks, doctorPermission{Check: "data directory", Status: "error", Detail: err.Error()})
		}
	} else if !info.IsDir() {
		checks = append(checks, doctorPermission{Check: "data directory", Status: "error", Detail: dataDir + " is not a directory"})
	} else {
		probe, err := os.CreateTemp(dataDir, ".doctor-probe-*")
		if err != nil {
			checks = append(checks, doctorPermission{Check: "data directory", Status: "error", Detail: "not writable: " + err.Error()})
		} else {
			name := probe.Name()
			_ = probe.Close()
			_ = os.Remove(name)
			checks = append(checks, doctorPermission{Check: "data directory", Status: "ok", Detail: "writable"})
		}
	}
	if platform.Name() == "windows" {
		for _, item := range []struct {
			label string
			path  string
		}{
			{"log directory ACL", platform.LogDir()},
			{"state directory ACL", platform.StateDir()},
			{"update directory ACL", platform.UpdateDir()},
			{"install directory ACL", platform.InstallDir()},
		} {
			if _, err := os.Stat(item.path); err == nil {
				if err := platform.VerifyProtectedDir(item.path); err != nil {
					checks = append(checks, doctorPermission{Check: item.label, Status: "error", Detail: err.Error()})
				} else {
					checks = append(checks, doctorPermission{Check: item.label, Status: "ok", Detail: "protected restricted DACL"})
				}
			} else if errors.Is(err, os.ErrNotExist) {
				checks = append(checks, doctorPermission{Check: strings.TrimSuffix(item.label, " ACL"), Status: "warning", Detail: item.path + " does not exist yet"})
			} else {
				checks = append(checks, doctorPermission{Check: strings.TrimSuffix(item.label, " ACL"), Status: "error", Detail: err.Error()})
			}
		}
	}
	_ = configLoaded
	return checks
}

func probeConnectivity(ctx context.Context, cfg config.Config) doctorConnectivity {
	result := doctorConnectivity{ServerURL: sanitizeServerURL(cfg.ServerURL)}
	base, err := enrollment.HTTPBaseFromServerURL(cfg.ServerURL)
	if err != nil {
		result.Error = err.Error()
		return result
	}
	parsed, err := url.Parse(base)
	if err != nil || parsed.Host == "" {
		result.Error = "server URL is invalid"
		return result
	}
	parsed.User = nil
	base = strings.TrimSuffix(parsed.String(), "/")
	result.ServerURL = sanitizeServerURL(base)
	transport := http.DefaultTransport.(*http.Transport).Clone()
	if cfg.AllowInsecureTLS {
		transport.TLSClientConfig = &tls.Config{InsecureSkipVerify: true} // #nosec G402 -- explicit local opt-in reported in diagnostics.
		result.TLSVerificationDisabled = true
	}
	client := &http.Client{Transport: transport, Timeout: doctorConnectivityTimeout}
	if ctx == nil {
		ctx = context.Background()
	}
	probeCtx, cancel := context.WithTimeout(ctx, doctorConnectivityTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(probeCtx, http.MethodGet, base+"/api/v1/health", nil)
	if err != nil {
		result.Error = "server URL is invalid"
		return result
	}
	request.Header.Set("user-agent", "monitoring-agent-doctor/"+buildinfo.Version)
	response, err := client.Do(request)
	if err != nil {
		if isTLSError(err) {
			result.TLSError = true
			result.Error = "TLS certificate verification failed: " + err.Error()
			return result
		}
		var netErr net.Error
		if errors.As(err, &netErr) && netErr.Timeout() {
			result.Error = "connection timed out"
			return result
		}
		var dnsErr *net.DNSError
		if errors.As(err, &dnsErr) {
			result.Error = "DNS resolution failed: " + dnsErr.Error()
			return result
		}
		result.Error = err.Error()
		return result
	}
	defer response.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 4096))
	result.Reachable = true
	result.StatusCode = response.StatusCode
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		result.Error = fmt.Sprintf("server responded with HTTP %d", response.StatusCode)
	}
	return result
}

func isTLSError(err error) bool {
	var unknownAuthority x509.UnknownAuthorityError
	if errors.As(err, &unknownAuthority) {
		return true
	}
	var hostname x509.HostnameError
	if errors.As(err, &hostname) {
		return true
	}
	var invalid x509.CertificateInvalidError
	if errors.As(err, &invalid) {
		return true
	}
	var recordHeader tls.RecordHeaderError
	if errors.As(err, &recordHeader) {
		return true
	}
	var verification *tls.CertificateVerificationError
	if errors.As(err, &verification) {
		return true
	}
	lower := strings.ToLower(err.Error())
	return strings.Contains(lower, "x509:") || strings.Contains(lower, "tls: failed to verify certificate") ||
		strings.Contains(lower, "tls handshake")
}

func doctorExitCode(report doctorReport) int {
	if !report.ConfigValid {
		return 1
	}
	if !report.Connectivity.Reachable {
		return 2
	}
	return 0
}

func writeDoctorHuman(out io.Writer, report doctorReport) {
	fmt.Fprintf(out, "Rackonte Agent doctor %s\n", report.AgentVersion)
	if report.Commit != "" {
		fmt.Fprintf(out, "commit: %s\n", report.Commit)
	}
	fmt.Fprintf(out, "platform: %s (%s)\n", report.Platform, report.Arch)
	osLabel := report.OS.OS
	if report.OS.Version != "" {
		osLabel += " " + report.OS.Version
	}
	if report.OS.Build != "" {
		osLabel += " (build " + report.OS.Build + ")"
	}
	if report.OS.Kernel != "" {
		osLabel += " kernel " + report.OS.Kernel
	}
	fmt.Fprintf(out, "os: %s\n", osLabel)
	if report.ConfigValid {
		fmt.Fprintf(out, "config: %s (valid)\n", report.ConfigPath)
	} else {
		fmt.Fprintf(out, "config: %s (INVALID: %s)\n", report.ConfigPath, report.ConfigError)
	}
	if report.ServerURL != "" {
		fmt.Fprintf(out, "serverUrl: %s\n", report.ServerURL)
	}
	printService := func(label string, status platform.ServiceStatus) {
		line := fmt.Sprintf("%s: installed=%t state=%s", label, status.Installed, status.State)
		if status.Account != "" {
			line += " account=" + status.Account
		}
		if status.Detail != "" {
			line += " (" + status.Detail + ")"
		}
		fmt.Fprintln(out, line)
	}
	printService("service", report.Service)
	printService("helperService", report.Helper)
	fmt.Fprintf(out, "enrollment: enrolled=%t credentialConfigured=%t enrollmentTokenPending=%t remoteManagementDisabled=%t",
		report.Enrollment.Enrolled, report.Enrollment.CredentialConfigured,
		report.Enrollment.EnrollmentTokenPending, report.Enrollment.RemoteManagementDisabled)
	if report.Enrollment.MachineID != "" {
		fmt.Fprintf(out, " machineId=%s", report.Enrollment.MachineID)
	}
	fmt.Fprintln(out)
	if report.Connectivity.Reachable {
		fmt.Fprintf(out, "connectivity: reachable=true status=%d tlsVerificationDisabled=%t\n",
			report.Connectivity.StatusCode, report.Connectivity.TLSVerificationDisabled)
	} else {
		fmt.Fprintf(out, "connectivity: reachable=false tlsError=%t tlsVerificationDisabled=%t error=%s\n",
			report.Connectivity.TLSError, report.Connectivity.TLSVerificationDisabled, report.Connectivity.Error)
	}
	fmt.Fprintln(out, "collectors:")
	for _, collector := range report.Collectors {
		line := fmt.Sprintf("  - %s: %s (supported=%t enabled=%t)", collector.Key, collector.State, collector.Supported, collector.Enabled)
		if collector.Detail != "" {
			line += " - " + collector.Detail
		}
		fmt.Fprintln(out, line)
	}
	fmt.Fprintln(out, "executables:")
	for _, executable := range report.Executables {
		if executable.Available {
			fmt.Fprintf(out, "  - %s: %s\n", executable.Name, executable.Path)
		} else {
			fmt.Fprintf(out, "  - %s: unavailable (%s)\n", executable.Name, executable.Detail)
		}
	}
	fmt.Fprintln(out, "permissions:")
	for _, permission := range report.Permissions {
		fmt.Fprintf(out, "  - [%s] %s", permission.Status, permission.Check)
		if permission.Detail != "" {
			fmt.Fprintf(out, ": %s", permission.Detail)
		}
		fmt.Fprintln(out)
	}
	fmt.Fprintln(out, "locations:")
	fmt.Fprintf(out, "  config: %s\n  dataDir: %s\n  logDir: %s\n  stateDir: %s\n  updateDir: %s\n  installDir: %s\n  installBinary: %s\n",
		report.Locations.Config, report.Locations.DataDir, report.Locations.LogDir,
		report.Locations.StateDir, report.Locations.UpdateDir, report.Locations.InstallDir,
		report.Locations.InstallBinary)
	for _, warning := range report.Warnings {
		fmt.Fprintf(out, "warning: %s\n", warning)
	}
}

func runDoctor(configPath string, jsonOutput bool, out io.Writer) int {
	report := buildDoctorReport(context.Background(), configPath)
	if jsonOutput {
		encoded, err := json.MarshalIndent(report, "", "  ")
		if err != nil {
			fmt.Fprintf(os.Stderr, "Rackonte Agent doctor failed to encode report: %v\n", err)
			return 1
		}
		fmt.Fprintln(out, string(encoded))
	} else {
		writeDoctorHuman(out, report)
	}
	return doctorExitCode(report)
}
