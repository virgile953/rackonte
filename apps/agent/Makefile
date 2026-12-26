APP_DIR := $(patsubst %/,%,$(dir $(abspath $(lastword $(MAKEFILE_LIST)))))

.PHONY: build build-all build-linux build-windows test race vet fmt fmtcheck check clean

build: build-all

build-all:
	VERSION="$(VERSION)" COMMIT="$(COMMIT)" BUILD_TIMESTAMP="$(BUILD_TIMESTAMP)" ./scripts/build.sh all

build-linux:
	VERSION="$(VERSION)" COMMIT="$(COMMIT)" BUILD_TIMESTAMP="$(BUILD_TIMESTAMP)" ./scripts/build.sh linux

build-windows:
	VERSION="$(VERSION)" COMMIT="$(COMMIT)" BUILD_TIMESTAMP="$(BUILD_TIMESTAMP)" ./scripts/build.sh windows

test:
	go test ./...

race:
	go test -race ./...

vet:
	go vet ./...

fmt:
	gofmt -w $$(find . -name '*.go' -not -path './dist/*')

fmtcheck:
	@test -z "$$(gofmt -l $$(find . -name '*.go' -not -path './dist/*'))" || \
		(echo "gofmt required for:"; gofmt -l $$(find . -name '*.go' -not -path './dist/*'); exit 1)

check: fmtcheck vet test

clean:
	rm -rf "$(APP_DIR)/dist"
