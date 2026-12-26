package updater

import (
	"fmt"
	"path/filepath"
	"strings"
)

// parseServiceCommandLine splits a Windows service BinaryPathName using the
// standard CommandLineToArgvW quoting/backslash rules. It is deliberately pure
// so the fixed service-command validation is unit-testable on every host.
func parseServiceCommandLine(line string) (string, []string) {
	var tokens []string
	var current strings.Builder
	inQuotes := false
	hasToken := false
	for index := 0; index < len(line); {
		character := line[index]
		if !inQuotes && (character == ' ' || character == '\t' || character == '\r' || character == '\n') {
			if hasToken {
				tokens = append(tokens, current.String())
				current.Reset()
				hasToken = false
			}
			index++
			continue
		}
		hasToken = true
		if character == '"' {
			inQuotes = !inQuotes
			index++
			continue
		}
		if character == '\\' {
			start := index
			for index < len(line) && line[index] == '\\' {
				index++
			}
			count := index - start
			if index < len(line) && line[index] == '"' {
				current.WriteString(strings.Repeat(`\`, count/2))
				if count%2 == 1 {
					current.WriteByte('"')
					index++
				} else {
					inQuotes = !inQuotes
					index++
				}
				continue
			}
			current.WriteString(strings.Repeat(`\`, count))
			continue
		}
		current.WriteByte(character)
		index++
	}
	if hasToken {
		tokens = append(tokens, current.String())
	}
	if len(tokens) == 0 {
		return "", nil
	}
	return tokens[0], tokens[1:]
}

// parseServiceExecutable extracts the executable path from a Windows service
// BinaryPathName, handling quoted paths with spaces.
func parseServiceExecutable(binaryPath string) string {
	executable, _ := parseServiceCommandLine(binaryPath)
	return executable
}

func isWindowsAbsolutePath(path string) bool {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" || strings.ContainsRune(trimmed, 0) {
		return false
	}
	if strings.HasPrefix(trimmed, `\\`) {
		return true
	}
	if len(trimmed) >= 3 && trimmed[1] == ':' && (trimmed[2] == '\\' || trimmed[2] == '/') {
		letter := trimmed[0]
		return (letter >= 'a' && letter <= 'z') || (letter >= 'A' && letter <= 'Z')
	}
	return false
}

// validateHelperServiceCommand validates that the helper service registration
// points at the fixed installed executable and runs only the fixed updater mode
// with an explicit absolute configuration path. Extra commands/arguments are
// rejected so the privileged service cannot be repurposed as a generic runner.
func validateHelperServiceCommand(binaryPath, expectedExecutable string) (string, error) {
	executable, args := parseServiceCommandLine(binaryPath)
	if strings.TrimSpace(executable) == "" {
		return "", fmt.Errorf("helper service binary path is empty")
	}
	if !strings.EqualFold(filepath.Clean(executable), filepath.Clean(expectedExecutable)) {
		return "", fmt.Errorf("helper service binary path does not match the installed agent")
	}
	if strings.Contains(executable, `"`) || strings.ContainsRune(executable, 0) {
		return "", fmt.Errorf("helper service binary path is malformed")
	}
	updaterMode := false
	configPath := ""
	expectConfig := false
	for _, arg := range args {
		if expectConfig {
			if strings.TrimSpace(arg) == "" || strings.HasPrefix(arg, "-") {
				return "", fmt.Errorf("helper service --config argument is invalid")
			}
			configPath = arg
			expectConfig = false
			continue
		}
		switch {
		case arg == "updater":
			if updaterMode {
				return "", fmt.Errorf("helper service command contains duplicate updater mode")
			}
			updaterMode = true
		case arg == "--config" || arg == "-config":
			if configPath != "" {
				return "", fmt.Errorf("helper service command contains duplicate --config")
			}
			expectConfig = true
		case strings.HasPrefix(arg, "--config=") || strings.HasPrefix(arg, "-config="):
			if configPath != "" {
				return "", fmt.Errorf("helper service command contains duplicate --config")
			}
			_, value, _ := strings.Cut(arg, "=")
			if strings.TrimSpace(value) == "" {
				return "", fmt.Errorf("helper service --config argument is invalid")
			}
			configPath = value
		default:
			return "", fmt.Errorf("helper service command contains unsupported argument %q", arg)
		}
	}
	if expectConfig {
		return "", fmt.Errorf("helper service --config is missing its path")
	}
	if !updaterMode {
		return "", fmt.Errorf("helper service is not configured in updater mode")
	}
	if configPath == "" {
		return "", fmt.Errorf("helper service is missing its --config path")
	}
	if !isWindowsAbsolutePath(configPath) {
		return "", fmt.Errorf("helper service config path must be absolute")
	}
	return filepath.Clean(configPath), nil
}
