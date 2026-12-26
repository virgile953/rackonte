// Command monitoring-agent is the Go implementation of the monitoring agent.
package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"runtime"
	"strings"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/agent"
	"github.com/virgile953/rackonte/apps/agent/internal/buildinfo"
	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/enrollment"
	"github.com/virgile953/rackonte/apps/agent/internal/logging"
)

func main() {
	os.Exit(run(os.Args[1:]))
}

func configSummary(path string, out io.Writer) error {
	cfg, err := config.Load(path)
	if err != nil {
		return err
	}
	identity := "machine credential configured"
	if cfg.MachineID == "" {
		identity = "enrollment token configured"
	} else if cfg.Credential == "" && cfg.EnrollmentToken != "" {
		identity = "machine id and enrollment token configured"
	}
	fmt.Fprintf(out, "Rackonte Agent monitoring-agent-go %s\n", buildinfo.Version)
	fmt.Fprintf(out, "config valid: %s\n", path)
	fmt.Fprintf(out, "serverUrl: %s\n", cfg.ServerURL)
	fmt.Fprintf(out, "identity: %s\n", identity)
	fmt.Fprintf(out, "dataDir: %s\n", cfg.DataDir)
	fmt.Fprintf(out, "logLevel: %s\n", cfg.LogLevel)
	fmt.Fprintf(out, "bufferLimit: %d\n", cfg.BufferLimit)
	fmt.Fprintf(out, "dockerEnabled: %t\n", cfg.DockerEnabled)
	fmt.Fprintf(out, "updatesEnabled: %t\n", cfg.UpdatesEnabled)
	if len(cfg.EnabledCollectors) == 0 {
		fmt.Fprintln(out, "enabledCollectors: all")
	} else {
		fmt.Fprintf(out, "enabledCollectors: %v\n", cfg.EnabledCollectors)
	}
	if cfg.LocalRestrictions != nil && cfg.LocalRestrictions.DisableRemoteManagement {
		fmt.Fprintln(out, "remoteManagementDisabled: true")
	} else {
		fmt.Fprintln(out, "remoteManagementDisabled: false")
	}
	return nil
}

func versionString() string {
	if buildinfo.Commit != "" {
		return fmt.Sprintf("Rackonte Agent monitoring-agent-go %s (%s)", buildinfo.Version, buildinfo.Commit)
	}
	return fmt.Sprintf("Rackonte Agent monitoring-agent-go %s", buildinfo.Version)
}

func helpText() string {
	return `Rackonte Agent (monitoring-agent-go)
Usage: rackonte-agent [--config PATH] [--version] [--check-config]
       rackonte-agent run [--config PATH]
       rackonte-agent service install|start|stop|restart|status|uninstall [--purge] [--config PATH]
       rackonte-agent service install --allow-localsystem-fallback [--config PATH]
       rackonte-agent doctor [--json] [--config PATH]
       rackonte-agent enroll [--replace-identity] [--server-url URL] [--config PATH]

Commands:
  run                     Run the agent in the foreground (default).
  service <action>        Manage the native Windows service (RackonteAgent) and helper.
  doctor                  Print non-sensitive diagnostics (config, service, connectivity, dependencies).
  enroll                  Enroll using an enrollment token read from stdin (never from arguments).
                          --replace-identity explicitly permits credential recovery for an
                          already-enrolled config using a machine-bound recovery token.

Options:
  --config PATH           Agent configuration file.
  --check-config          Validate configuration and print a non-sensitive summary.
  --version               Print the agent version.
  --json                  Machine-readable output (doctor).
  --purge                 With service uninstall, also remove config and local data.
  --allow-localsystem-fallback
                          With service install, explicitly allow falling back to
                          LocalSystem if NT SERVICE\RackonteAgent cannot be registered
                          (default: fail with a diagnostic instead of escalating).
  --help                  Show this help.`
}

type cliOptions struct {
	command         string
	positional      []string
	checkConfig     bool
	jsonOutput      bool
	purge           bool
	serverURL       string
	replaceIdentity bool
	version         bool
	help            bool
	// allowLocalSystemFallback is an explicit administrator opt-in required
	// before service install may use LocalSystem instead of the low-privilege
	// virtual service account.
	allowLocalSystemFallback bool
}

// parseCLI scans flags and subcommands. --config is parsed by
// config.PathFromArgs so its existing precedence and syntax stay identical.
func parseCLI(args []string) (cliOptions, error) {
	var options cliOptions
	for index := 0; index < len(args); index++ {
		arg := args[index]
		switch {
		case arg == "--version" || arg == "-version":
			options.version = true
		case arg == "--help" || arg == "-help" || arg == "-h":
			options.help = true
		case arg == "--check-config" || arg == "-check-config":
			options.checkConfig = true
		case arg == "--json" || arg == "-json":
			options.jsonOutput = true
		case arg == "--purge" || arg == "-purge":
			options.purge = true
		case arg == allowLocalSystemFallbackFlag || arg == "-allow-localsystem-fallback":
			options.allowLocalSystemFallback = true
		case arg == "--replace-identity" || arg == "-replace-identity":
			options.replaceIdentity = true
		case arg == "--config" || arg == "-config":
			if index+1 >= len(args) {
				return options, fmt.Errorf("%s requires a path", arg)
			}
			index++
		case strings.HasPrefix(arg, "--config=") || strings.HasPrefix(arg, "-config="):
			// parsed by config.PathFromArgs
		case arg == "--server-url" || arg == "-server-url":
			if index+1 >= len(args) {
				return options, fmt.Errorf("%s requires a URL", arg)
			}
			options.serverURL = args[index+1]
			index++
		case strings.HasPrefix(arg, "--server-url=") || strings.HasPrefix(arg, "-server-url="):
			_, value, _ := strings.Cut(arg, "=")
			options.serverURL = value
		case strings.HasPrefix(arg, "--token") || strings.HasPrefix(arg, "-token") ||
			strings.HasPrefix(arg, "--enrollment-token") || strings.HasPrefix(arg, "-enrollment-token"):
			return options, fmt.Errorf("enrollment tokens must be provided on stdin, never as a command-line argument")
		case strings.HasPrefix(arg, "-"):
			return options, fmt.Errorf("unknown option %s", arg)
		default:
			if options.command == "" {
				options.command = arg
			} else {
				options.positional = append(options.positional, arg)
			}
		}
	}
	return options, nil
}

func run(args []string) int {
	// A process started by the Windows Service Control Manager is dispatched
	// before normal CLI handling.
	if handled, code := platformServiceEntry(args); handled {
		return code
	}
	options, err := parseCLI(args)
	if err != nil {
		fmt.Fprintf(os.Stderr, "Rackonte Agent: %v\n", err)
		return 2
	}
	if options.version {
		fmt.Println(versionString())
		return 0
	}
	if options.help {
		fmt.Println(helpText())
		return 0
	}
	if options.replaceIdentity && options.command != "enroll" {
		fmt.Fprintln(os.Stderr, "Rackonte Agent: --replace-identity is only valid with enroll")
		return 2
	}
	path, err := config.PathFromArgs(args)
	if err != nil {
		logger := logging.New("info")
		logger.Error("agent failed to start", map[string]any{"error": err.Error()})
		return 1
	}
	switch options.command {
	case "":
		if options.checkConfig {
			if err := configSummary(path, os.Stdout); err != nil {
				fmt.Fprintf(os.Stderr, "Rackonte Agent config check failed: %v\n", err)
				return 1
			}
			return 0
		}
		return runForegroundAgent(path)
	case "run":
		if options.checkConfig {
			if err := configSummary(path, os.Stdout); err != nil {
				fmt.Fprintf(os.Stderr, "Rackonte Agent config check failed: %v\n", err)
				return 1
			}
			return 0
		}
		return runForegroundAgent(path)
	case "service":
		if len(options.positional) == 0 {
			fmt.Fprintln(os.Stderr, "Usage: rackonte-agent service install|start|stop|restart|status|uninstall [--purge]")
			return 2
		}
		if options.allowLocalSystemFallback && options.positional[0] != "install" {
			fmt.Fprintln(os.Stderr, "Rackonte Agent: --allow-localsystem-fallback is only valid with service install")
			return 2
		}
		if options.allowLocalSystemFallback && runtime.GOOS != "windows" {
			fmt.Fprintln(os.Stderr, "Rackonte Agent: LocalSystem service fallback is only supported on Windows")
			return 2
		}
		previousFallback := serviceInstallAllowLocalSystemFallback
		serviceInstallAllowLocalSystemFallback = options.allowLocalSystemFallback
		code := runServiceCommand(options.positional[0], options.positional[1:], options.purge, path)
		serviceInstallAllowLocalSystemFallback = previousFallback
		return code
	case "doctor":
		return runDoctor(path, options.jsonOutput, os.Stdout)
	case "enroll":
		return runEnrollWithOptions(path, options.serverURL, options.replaceIdentity, os.Stdin, os.Stdout)
	default:
		fmt.Fprintf(os.Stderr, "Rackonte Agent: unknown command %q\n", options.command)
		fmt.Fprintln(os.Stderr, helpText())
		return 2
	}
}

func runForegroundAgent(path string) int {
	logger := logging.New("info")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stopReason, restore := installForegroundSignals(cancel)
	defer restore()
	return runAgentWithContext(ctx, path, logger, stopReason, nil)
}

// runAgentWithContext loads config, enrolls when needed, starts the runtime and
// blocks until shutdown. ready (optional) is invoked once the runtime started.
func runAgentWithContext(
	ctx context.Context,
	path string,
	logger *logging.Logger,
	stopReason func() string,
	ready func(),
) int {
	if logger == nil {
		logger = logging.New("info")
	}
	cfg, err := config.Load(path)
	if err != nil {
		logger.Error("agent failed to start", map[string]any{"error": err.Error()})
		return 1
	}
	logger.SetLevel(cfg.LogLevel)

	if cfg.MachineID == "" || cfg.Credential == "" {
		if cfg.EnrollmentToken == "" {
			logger.Error("agent failed to start", map[string]any{"error": "No machine identity and no enrollment token available"})
			return 1
		}
		logger.Info("enrolling agent", map[string]any{"serverUrl": cfg.ServerURL})
		enrolled, enrollErr := enrollment.Enroll(ctx, cfg, path)
		if enrollErr != nil {
			if ctx.Err() != nil {
				logger.Info("enrollment canceled by shutdown signal", nil)
				return 0
			}
			logger.Error("agent failed to start", map[string]any{"error": enrollErr.Error()})
			return 1
		}
		cfg = enrolled
		logger.Info("agent enrolled", map[string]any{"machineId": cfg.MachineID})
	}

	runtime := agent.New(cfg, logger)
	if err := runtime.Start(ctx); err != nil {
		if ctx.Err() != nil {
			logger.Info("agent startup canceled by shutdown signal", nil)
			return 0
		}
		logger.Error("agent failed to start", map[string]any{"error": err.Error()})
		return 1
	}
	if ready != nil {
		ready()
	}
	select {
	case <-ctx.Done():
	case <-runtime.Done():
	}
	reason := "manual"
	if stopReason != nil {
		if value := stopReason(); value != "" {
			reason = value
		}
	}
	// Stop is idempotent; it also handles the fatal/revoked path where the
	// runtime has already closed Done.
	runtime.Stop(reason)
	return 0
}

func runEnroll(path, serverURL string, stdin io.Reader, stdout io.Writer) int {
	return runEnrollWithOptions(path, serverURL, false, stdin, stdout)
}

func runEnrollWithOptions(path, serverURL string, replaceIdentity bool, stdin io.Reader, stdout io.Writer) int {
	trimmedURL := strings.TrimSpace(serverURL)
	info, statErr := os.Stat(path)
	configExists := statErr == nil && !info.IsDir()
	var cfg config.Config
	if configExists {
		loaded, err := config.LoadForEnrollment(path)
		if err != nil {
			fmt.Fprintf(os.Stderr, "Enrollment failed: %v\n", err)
			return 1
		}
		cfg = loaded
		if cfg.MachineID != "" && cfg.Credential != "" && !replaceIdentity {
			fmt.Fprintln(os.Stderr, "Enrollment failed: agent is already enrolled; use --replace-identity with a machine-bound recovery token to replace credentials")
			return 1
		}
		if replaceIdentity && (cfg.MachineID == "" || cfg.Credential == "") {
			fmt.Fprintln(os.Stderr, "Enrollment failed: --replace-identity requires an existing enrolled configuration")
			return 1
		}
		if trimmedURL != "" && !replaceIdentity {
			cfg.ServerURL = trimmedURL
		}
	} else {
		if replaceIdentity {
			fmt.Fprintln(os.Stderr, "Enrollment failed: --replace-identity requires an existing enrolled configuration")
			return 1
		}
		if trimmedURL == "" {
			fmt.Fprintln(os.Stderr, "Enrollment failed: configuration not found; provide --server-url or run the installer")
			return 1
		}
		cfg = config.Defaults()
		cfg.ServerURL = trimmedURL
	}
	raw, err := io.ReadAll(io.LimitReader(stdin, 4096))
	if err != nil {
		fmt.Fprintf(os.Stderr, "Enrollment failed: unable to read enrollment token from stdin: %v\n", err)
		return 1
	}
	token := strings.TrimSpace(string(raw))
	if token == "" {
		fmt.Fprintln(os.Stderr, "Enrollment failed: no enrollment token was provided on stdin")
		return 1
	}
	if strings.ContainsAny(token, " \t\r\n") {
		fmt.Fprintln(os.Stderr, "Enrollment failed: enrollment token must not contain whitespace")
		return 1
	}
	if len(token) < 8 || len(token) > 200 {
		fmt.Fprintln(os.Stderr, "Enrollment failed: enrollment token length is invalid")
		return 1
	}
	cfg.EnrollmentToken = token
	if err := cfg.Validate(); err != nil {
		fmt.Fprintf(os.Stderr, "Enrollment failed: invalid agent configuration: %v\n", err)
		return 1
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	var enrolled config.Config
	if replaceIdentity {
		enrolled, err = enrollment.EnrollReplace(ctx, cfg, path)
	} else {
		enrolled, err = enrollment.Enroll(ctx, cfg, path)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "Enrollment failed: %v\n", err)
		return 1
	}
	fmt.Fprintf(stdout, "Enrollment complete. Machine ID: %s\n", enrolled.MachineID)
	return 0
}
