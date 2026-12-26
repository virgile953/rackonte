package speedtest

import (
	"net"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

const fakeIperf3Output = `printf '[  5]   0.00-1.00   sec  12.5 MBytes  105 Mbits/sec    0   1.00 MBytes\n'
printf '[  5]   1.00-2.00   sec  12.5 MBytes  105 Mbits/sec    0   1.00 MBytes\n'
printf '[  5]   0.00-2.00   sec  25.0 MBytes  105 Mbits/sec    0   1.00 MBytes\n'
`

func fakeIperf3(t *testing.T, body string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell fake iperf3 is only supported on Unix")
	}
	path := filepath.Join(t.TempDir(), "iperf3")
	content := "#!/bin/sh\n" + body
	if err := os.WriteFile(path, []byte(content), 0o755); err != nil {
		t.Fatalf("write fake iperf3: %v", err)
	}
	return path
}

func tcpTestPort(t *testing.T) int {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			connection, err := listener.Accept()
			if err != nil {
				return
			}
			_ = connection.Close()
		}
	}()
	t.Cleanup(func() {
		_ = listener.Close()
		<-done
	})
	return listener.Addr().(*net.TCPAddr).Port
}
