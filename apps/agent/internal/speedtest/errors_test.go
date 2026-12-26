package speedtest

import (
	"context"
	"errors"
	"net"
	"testing"
)

func TestClassifyIperf3Error(t *testing.T) {
	cases := []struct {
		stderr string
		code   string
	}{
		{"iperf3: error - the server is busy running a test. try again later", CodeServerBusy},
		{"iperf3: error - unable to connect to server: Connection refused", CodeConnectionRefused},
		{"connectex: No connection could be made because the target machine actively refused it.", CodeConnectionRefused},
		{"connect failed: Connection timed out", CodeConnectionTimeout},
		{"connectex: A connection attempt failed because the connected party did not properly respond after a period of time", CodeConnectionTimeout},
		{"No route to host", CodeHostUnreachable},
		{"connectex: A socket operation was attempted to an unreachable host.", CodeHostUnreachable},
		{"connectex: A socket operation was attempted to an unreachable network.", CodeHostUnreachable},
		{"Name or service not known", CodeDNSFailure},
		{"lookup bad.invalid: no such host is known.", CodeDNSFailure},
		{"getaddrinfo failed", CodeDNSFailure},
		{"dial tcp: missing port in address", CodeInvalidConfiguration},
		{"iperf3: error - control socket has closed unexpectedly: protocol mismatch", CodeProtocolMismatch},
		{"Authentication required", CodeAuthenticationRequired},
		{"iperf3: unrecognized option '--omit'", CodeServerRejectedParameters},
		{"iperf3: error - something odd happened", CodeUnknownError},
	}
	for _, testCase := range cases {
		failure := ClassifyIperf3Error(testCase.stderr, errors.New("exit status 1"))
		if failure.Code != testCase.code {
			t.Fatalf("%q code = %q, want %q (detail %q)", testCase.stderr, failure.Code, testCase.code, failure.Detail)
		}
	}
}

func TestClassifyConnectionError(t *testing.T) {
	cases := []struct {
		name string
		err  error
		code string
	}{
		{"dns", &net.DNSError{Err: "no such host", Name: "bad.invalid", IsNotFound: true}, CodeDNSFailure},
		{"invalid address", &net.AddrError{Err: "missing port in address", Addr: "bad"}, CodeInvalidConfiguration},
		{"deadline", context.DeadlineExceeded, CodeConnectionTimeout},
		{"windows refused", errors.New("dial tcp: connectex: No connection could be made because the target machine actively refused it."), CodeConnectionRefused},
		{"windows unreachable", errors.New("dial tcp: connectex: A socket operation was attempted to an unreachable host."), CodeHostUnreachable},
		{"unknown", errors.New("dial tcp: odd failure"), CodeUnknownError},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			failure := ClassifyConnectionError(testCase.err)
			if failure.Code != testCase.code {
				t.Fatalf("code = %q, want %q (detail %q)", failure.Code, testCase.code, failure.Detail)
			}
		})
	}
	if failure := ClassifyConnectionError(nil); failure == nil || failure.Code != CodeUnknownError {
		t.Fatalf("nil error classification = %+v", failure)
	}
}

func TestClassifyJSONError(t *testing.T) {
	failure := ClassifyIperf3Error(`{"error":"the server is busy running a test"}`, nil)
	if failure.Code != CodeServerBusy {
		t.Fatalf("code = %q", failure.Code)
	}
}

func TestRetryPolicyClassification(t *testing.T) {
	policy := RetryPolicy{OnBusy: true, OnRefused: true, OnTimeout: true}
	busy := newFailure(CodeServerBusy, "busy")
	if !busy.RetryableOnPort(policy) || !busy.RetryableOnServer(policy) {
		t.Fatal("busy should retry on port and server")
	}
	unsupported := newFailure(CodeUnsupportedIperf3Version, "unsupported")
	if unsupported.RetryableOnPort(policy) || unsupported.RetryableOnServer(policy) {
		t.Fatal("unsupported versions are terminal")
	}
	traffic := newFailure(CodeServerBusy, "busy")
	traffic.Traffic = true
	if traffic.RetryableOnPort(policy) || traffic.RetryableOnServer(policy) {
		t.Fatal("traffic failures must never retry")
	}
	policy.OnBusy = false
	if busy.RetryableOnPort(policy) {
		t.Fatal("disabled busy retry must not retry")
	}
}
