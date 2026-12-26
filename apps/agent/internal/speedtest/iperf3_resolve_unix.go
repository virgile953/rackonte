//go:build !windows

package speedtest

import (
	"fmt"
	"os/exec"
	"strings"
)

func resolveIperf3Binary(binary string) (string, *Iperf3Failure) {
	binary = strings.TrimSpace(binary)
	if binary == "" {
		found, err := exec.LookPath("iperf3")
		if err != nil {
			return "", newFailure(
				CodeIperf3NotInstalled,
				"iperf3 is not installed on this machine (not found in PATH); install iperf3 (for example: apt install iperf3) to run external server speedtests",
			)
		}
		return found, nil
	}
	if resolved, err := exec.LookPath(binary); err == nil {
		return resolved, nil
	}
	return "", newFailure(
		CodeIperf3NotInstalled,
		fmt.Sprintf(
			"iperf3 is not installed on this machine (%s); install iperf3 to run external server speedtests",
			binary,
		),
	)
}
