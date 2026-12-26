package speedtest

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func testServer(t *testing.T) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/latency", func(writer http.ResponseWriter, _ *http.Request) {
		writer.Header().Set("content-type", "text/plain")
		_, _ = writer.Write([]byte("ok\n"))
	})
	mux.HandleFunc("/download", func(writer http.ResponseWriter, _ *http.Request) {
		chunk := make([]byte, 64*1024)
		deadline := time.Now().Add(500 * time.Millisecond)
		for index := 0; index < 160 && time.Now().Before(deadline); index++ {
			if _, err := writer.Write(chunk); err != nil {
				return
			}
			if flusher, ok := writer.(http.Flusher); ok {
				flusher.Flush()
			}
		}
	})
	mux.HandleFunc("/upload", func(writer http.ResponseWriter, request *http.Request) {
		_, _ = io.Copy(io.Discard, request.Body)
		writer.WriteHeader(http.StatusOK)
	})
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	return server
}

func TestRunReportsProgressAndFinalMetrics(t *testing.T) {
	server := testServer(t)
	var mu sync.Mutex
	var phases []string
	result := Run(
		context.Background(),
		Options{
			LatencyURL:       server.URL + "/latency",
			DownloadURL:      server.URL + "/download",
			UploadURL:        server.URL + "/upload",
			LatencyProbes:    4,
			DownloadDuration: 300 * time.Millisecond,
			UploadDuration:   300 * time.Millisecond,
			MaxDownloadBytes: 8 << 20,
			MaxUploadBytes:   8 << 20,
		},
		func(event Event) {
			mu.Lock()
			defer mu.Unlock()
			if len(phases) == 0 || phases[len(phases)-1] != event.Phase {
				phases = append(phases, event.Phase)
			}
			if event.Progress < 0 || event.Progress > 1 {
				t.Errorf("progress out of range: %f", event.Progress)
			}
		},
	)
	if result.Status != StatusComplete {
		t.Fatalf("expected complete, got %s (%s)", result.Status, result.Error)
	}
	if result.LatencyMs == nil || *result.LatencyMs <= 0 {
		t.Fatalf("expected latency, got %v", result.LatencyMs)
	}
	if result.JitterMs == nil {
		t.Fatal("expected jitter")
	}
	if result.DownloadMbps == nil || *result.DownloadMbps <= 0 {
		t.Fatalf("expected download rate, got %v", result.DownloadMbps)
	}
	if result.UploadMbps == nil || *result.UploadMbps <= 0 {
		t.Fatalf("expected upload rate, got %v", result.UploadMbps)
	}
	if result.Bytes <= 0 {
		t.Fatalf("expected transferred bytes, got %d", result.Bytes)
	}
	if result.Elapsed <= 0 {
		t.Fatal("expected elapsed duration")
	}
	mu.Lock()
	defer mu.Unlock()
	want := []string{"latency", "download", "upload"}
	if len(phases) < len(want) || phases[0] != want[0] || phases[len(phases)-1] != want[2] {
		t.Fatalf("unexpected phases: %v", phases)
	}
}

func TestRunReportsCancellation(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/latency", func(writer http.ResponseWriter, _ *http.Request) {
		_, _ = writer.Write([]byte("ok\n"))
	})
	mux.HandleFunc("/download", func(writer http.ResponseWriter, request *http.Request) {
		_, _ = writer.Write([]byte("x"))
		if flusher, ok := writer.(http.Flusher); ok {
			flusher.Flush()
		}
		<-request.Context().Done()
	})
	server := httptest.NewServer(mux)
	defer server.Close()
	ctx, cancel := context.WithCancelCause(context.Background())
	go func() {
		time.Sleep(40 * time.Millisecond)
		cancel(ErrCanceled)
	}()
	result := Run(ctx, Options{
		LatencyURL:       server.URL + "/latency",
		DownloadURL:      server.URL + "/download",
		UploadURL:        server.URL + "/upload",
		LatencyProbes:    10,
		DownloadDuration: 2 * time.Second,
		UploadDuration:   2 * time.Second,
		MaxDownloadBytes: 8 << 20,
		MaxUploadBytes:   8 << 20,
	}, nil)
	if result.Status != StatusCanceled {
		t.Fatalf("expected cancelled, got %s (%s)", result.Status, result.Error)
	}
}

func TestRunReportsTimeout(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/latency", func(writer http.ResponseWriter, request *http.Request) {
		select {
		case <-request.Context().Done():
		case <-time.After(2 * time.Second):
		}
	})
	server := httptest.NewServer(mux)
	defer server.Close()
	ctx, cancel := context.WithTimeoutCause(context.Background(), 150*time.Millisecond, ErrTimeout)
	defer cancel()
	result := Run(ctx, Options{
		LatencyURL:       server.URL + "/latency",
		DownloadURL:      server.URL + "/download",
		UploadURL:        server.URL + "/upload",
		LatencyProbes:    6,
		DownloadDuration: 2 * time.Second,
		UploadDuration:   2 * time.Second,
		MaxDownloadBytes: 8 << 20,
		MaxUploadBytes:   8 << 20,
	}, nil)
	if result.Status != StatusTimedOut {
		t.Fatalf("expected timed out, got %s (%s)", result.Status, result.Error)
	}
}

func TestRunRejectsInvalidOptions(t *testing.T) {
	result := Run(context.Background(), Options{}, nil)
	if result.Status != StatusFailed || result.Error == "" {
		t.Fatalf("expected failed validation, got %+v", result)
	}
}

func TestDownloadHonorsExactByteCap(t *testing.T) {
	payload := strings.Repeat("x", 256*1024)
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		_, _ = writer.Write([]byte(payload))
	}))
	defer server.Close()
	const capBytes = int64(12345)
	total, _, err := download(
		context.Background(),
		server.Client(),
		server.URL,
		5*time.Second,
		capBytes,
		func(float64, int64, float64) {},
	)
	if err != nil {
		t.Fatalf("download: %v", err)
	}
	if total != capBytes {
		t.Fatalf("downloaded %d bytes, want exact cap %d", total, capBytes)
	}
}

func TestGeneratorReaderHonorsCapAndDeadline(t *testing.T) {
	pattern := make([]byte, 1024)
	reader := &generatorReader{
		pattern:  pattern,
		maxBytes: 2048,
		deadline: time.Now().Add(time.Second),
		ctx:      context.Background(),
	}
	buffer := make([]byte, 512)
	total := 0
	for {
		read, err := reader.Read(buffer)
		total += read
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("unexpected read error: %v", err)
		}
	}
	if total != 2048 {
		t.Fatalf("expected 2048 bytes, got %d", total)
	}
}
