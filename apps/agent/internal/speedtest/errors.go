package speedtest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strings"
)

// Structured speedtest error codes shared with the dashboard.
const (
	CodeServerBusy               = "SERVER_BUSY"
	CodeConnectionRefused        = "CONNECTION_REFUSED"
	CodeConnectionTimeout        = "CONNECTION_TIMEOUT"
	CodeHostUnreachable          = "HOST_UNREACHABLE"
	CodeDNSFailure               = "DNS_FAILURE"
	CodeProtocolMismatch         = "PROTOCOL_MISMATCH"
	CodeAuthenticationRequired   = "AUTHENTICATION_REQUIRED"
	CodeServerRejectedParameters = "SERVER_REJECTED_PARAMETERS"
	CodeIperf3NotInstalled       = "IPERF3_NOT_INSTALLED"
	CodeUnsupportedIperf3Version = "UNSUPPORTED_IPERF3_VERSION"
	CodeInvalidConfiguration     = "INVALID_CONFIGURATION"
	CodeTrafficLimitReached      = "TRAFFIC_LIMIT_REACHED"
	CodeCancelled                = "CANCELLED"
	CodeTestTimeout              = "TEST_TIMEOUT"
	CodeUnknownError             = "UNKNOWN_ERROR"
)

// Iperf3Failure is a classified iperf3 or connection failure.
type Iperf3Failure struct {
	Code    string
	Detail  string
	Bytes   int64
	Traffic bool
}

func (failure *Iperf3Failure) Error() string {
	if failure == nil {
		return ""
	}
	return failure.Detail
}

// RetryableOnPort reports whether another port on the same server may work.
func (failure *Iperf3Failure) RetryableOnPort(policy RetryPolicy) bool {
	if failure == nil || failure.Traffic {
		return false
	}
	switch failure.Code {
	case CodeServerBusy:
		return policy.OnBusy
	case CodeConnectionRefused:
		return policy.OnRefused
	case CodeConnectionTimeout:
		return policy.OnTimeout
	default:
		return false
	}
}

// RetryableOnServer reports whether another server may work.
func (failure *Iperf3Failure) RetryableOnServer(policy RetryPolicy) bool {
	if failure == nil || failure.Traffic {
		return false
	}
	switch failure.Code {
	case CodeServerBusy:
		return policy.OnBusy
	case CodeConnectionRefused:
		return policy.OnRefused
	case CodeConnectionTimeout:
		return policy.OnTimeout
	case CodeHostUnreachable, CodeDNSFailure, CodeProtocolMismatch,
		CodeServerRejectedParameters, CodeAuthenticationRequired:
		return true
	default:
		return false
	}
}

// ClassifyIperf3Error turns stderr, a wait error or a context error into a
// stable code. Output is sanitized and bounded before it reaches the dashboard.
func ClassifyIperf3Error(stderr string, waitError error) *Iperf3Failure {
	detail := sanitizeError(stderr)
	if detail == "" && waitError != nil {
		detail = sanitizeError(waitError.Error())
	}
	lower := strings.ToLower(detail)

	if payload := parseJSONError(stderr); payload != "" {
		lower = strings.ToLower(payload)
		detail = payload
	}
	switch {
	case strings.Contains(lower, "server is busy") ||
		strings.Contains(lower, "server is currently busy"):
		return &Iperf3Failure{Code: CodeServerBusy, Detail: detail}
	case strings.Contains(lower, "connection refused") ||
		strings.Contains(lower, "actively refused") ||
		strings.Contains(lower, "wsaeconnrefused"):
		return &Iperf3Failure{Code: CodeConnectionRefused, Detail: detail}
	case strings.Contains(lower, "no route to host"),
		strings.Contains(lower, "network is unreachable"),
		strings.Contains(lower, "host is unreachable"),
		strings.Contains(lower, "host unreachable"),
		strings.Contains(lower, "network unreachable"),
		strings.Contains(lower, "unreachable host"),
		strings.Contains(lower, "unreachable network"),
		strings.Contains(lower, "destination host unreachable"),
		strings.Contains(lower, "destination net unreachable"),
		strings.Contains(lower, "network is down"),
		strings.Contains(lower, "host is down"):
		return &Iperf3Failure{Code: CodeHostUnreachable, Detail: detail}
	case strings.Contains(lower, "name or service not known"),
		strings.Contains(lower, "nodename nor servname"),
		strings.Contains(lower, "temporary failure in name resolution"),
		strings.Contains(lower, "no such host"),
		strings.Contains(lower, "server misbehaving"),
		strings.Contains(lower, "name resolution"),
		strings.Contains(lower, "getaddrinfo"),
		strings.Contains(lower, "unknown host"):
		return &Iperf3Failure{Code: CodeDNSFailure, Detail: detail}
	case strings.Contains(lower, "authentication") ||
		strings.Contains(lower, "password") ||
		strings.Contains(lower, "access denied"):
		return &Iperf3Failure{Code: CodeAuthenticationRequired, Detail: detail}
	case strings.Contains(lower, "timed out") ||
		strings.Contains(lower, "timeout") ||
		strings.Contains(lower, "deadline exceeded") ||
		strings.Contains(lower, "did not properly respond") ||
		strings.Contains(lower, "failed to respond") ||
		strings.Contains(lower, "semaphore timeout"):
		return &Iperf3Failure{Code: CodeConnectionTimeout, Detail: detail}
	case strings.Contains(lower, "invalid argument") ||
		strings.Contains(lower, "invalid address") ||
		strings.Contains(lower, "missing port in address") ||
		strings.Contains(lower, "unknown port") ||
		strings.Contains(lower, "invalid port") ||
		strings.Contains(lower, "requested address is not valid") ||
		strings.Contains(lower, "no such device or address"):
		return &Iperf3Failure{Code: CodeInvalidConfiguration, Detail: detail}
	case strings.Contains(lower, "unknown parameter") ||
		strings.Contains(lower, "unrecognized option") ||
		strings.Contains(lower, "illegal option") ||
		strings.Contains(lower, "invalid option") ||
		strings.Contains(lower, "option not supported"):
		return &Iperf3Failure{Code: CodeServerRejectedParameters, Detail: detail}
	case strings.Contains(lower, "protocol") && strings.Contains(lower, "mismatch"):
		return &Iperf3Failure{Code: CodeProtocolMismatch, Detail: detail}
	case strings.Contains(lower, "unsupported iperf3") ||
		strings.Contains(lower, "unsupported version"):
		return &Iperf3Failure{Code: CodeUnsupportedIperf3Version, Detail: detail}
	case strings.Contains(lower, "not installed") ||
		strings.Contains(lower, "executable file not found") ||
		strings.Contains(lower, "no such file or directory"):
		return &Iperf3Failure{Code: CodeIperf3NotInstalled, Detail: detail}
	case strings.Contains(lower, "traffic limit"):
		return &Iperf3Failure{Code: CodeTrafficLimitReached, Detail: detail}
	default:
		return &Iperf3Failure{Code: CodeUnknownError, Detail: detail}
	}
}

// ClassifyConnectionError classifies a TCP dial/connection error from Go's
// net package or Windows Winsock. It never defaults to CONNECTION_REFUSED for
// unrelated failures; unrecognized errors remain UNKNOWN_ERROR with detail.
func ClassifyConnectionError(err error) *Iperf3Failure {
	if err == nil {
		return newFailure(CodeUnknownError, "connection failed")
	}
	if errors.Is(err, context.Canceled) {
		return newFailure(CodeCancelled, "speedtest cancelled")
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return newFailure(CodeConnectionTimeout, err.Error())
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		return newFailure(CodeDNSFailure, err.Error())
	}
	var addrErr *net.AddrError
	if errors.As(err, &addrErr) {
		return newFailure(CodeInvalidConfiguration, err.Error())
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return newFailure(CodeConnectionTimeout, err.Error())
	}
	return ClassifyIperf3Error("", err)
}

func contextFailure(ctx context.Context) *Iperf3Failure {
	switch statusFromContext(ctx) {
	case StatusCanceled:
		return &Iperf3Failure{Code: CodeCancelled, Detail: "speedtest cancelled"}
	case StatusTimedOut:
		return &Iperf3Failure{Code: CodeTestTimeout, Detail: "speedtest timed out"}
	default:
		return &Iperf3Failure{Code: CodeUnknownError, Detail: "speedtest interrupted"}
	}
}

func sanitizeError(value string) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return ""
	}
	var builder strings.Builder
	for _, character := range value {
		if character == '\n' || character == '\r' || character == '\t' {
			builder.WriteRune(' ')
			continue
		}
		if character < 0x20 || character == 0x7f {
			continue
		}
		builder.WriteRune(character)
	}
	return truncateError(strings.Join(strings.Fields(builder.String()), " "))
}

func parseJSONError(stderr string) string {
	trimmed := strings.TrimSpace(stderr)
	if !strings.HasPrefix(trimmed, "{") {
		return ""
	}
	var payload struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal([]byte(trimmed), &payload); err != nil {
		return ""
	}
	return strings.TrimSpace(payload.Error)
}

func newFailure(code string, detail string) *Iperf3Failure {
	if detail == "" {
		detail = code
	}
	return &Iperf3Failure{Code: code, Detail: sanitizeError(detail)}
}

func failureFromError(err error) *Iperf3Failure {
	var failure *Iperf3Failure
	if errors.As(err, &failure) {
		return failure
	}
	return newFailure(CodeUnknownError, fmt.Sprintf("%v", err))
}
