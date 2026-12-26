package updater

import (
	"bytes"
	"crypto/ed25519"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/virgile953/rackonte/apps/agent/internal/platform"
)

// OfficialReleasePublicKeyPEM is the embedded Rackonte official Ed25519
// release public key from config/official-release-keys.json. Only public keys
// are embedded; trusted keys are never taken from downloaded metadata.
const OfficialReleasePublicKeyPEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAIDeHcvCXp/7k2Xa26VZUP7jbzCb8+92RtZO8/Iqm/hg=
-----END PUBLIC KEY-----`

// TrustedReleasePublicKeys is the trusted key list used by agent staging and
// the privileged helper. Tests may override it with synthetic keys; production
// code always retains the embedded official key and additionally loads
// admin-managed custom public keys from the fixed protected key file. Keys are
// never taken from downloaded catalog/manifest metadata.
var TrustedReleasePublicKeys = []string{OfficialReleasePublicKeyPEM}

// TrustedReleaseKeysPath is a seam for tests to point the custom public-key
// file loader at a temporary path. Production uses the fixed protected path
// under the install directory on Windows.
var TrustedReleaseKeysPath = platform.TrustedReleaseKeysPath

// MaxCustomReleaseKeysBytes bounds the admin-managed custom release key file.
const MaxCustomReleaseKeysBytes = 64 * 1024

// parseCustomReleaseKeys strictly validates one or more PEM-encoded Ed25519
// PUBLIC KEY blocks with no extra data, headers or other block types.
func parseCustomReleaseKeys(raw []byte) ([]string, error) {
	remaining := bytes.TrimSpace(raw)
	if len(remaining) == 0 {
		return nil, fmt.Errorf("release key file is empty")
	}
	const blockHeader = "-----BEGIN PUBLIC KEY-----"
	var keys []string
	for len(remaining) > 0 {
		if !bytes.HasPrefix(remaining, []byte(blockHeader)) {
			return nil, fmt.Errorf("unexpected non-PEM or unsupported PEM data")
		}
		block, rest := pem.Decode(remaining)
		if block == nil {
			return nil, fmt.Errorf("malformed PEM block")
		}
		if len(block.Headers) != 0 {
			return nil, fmt.Errorf("PEM headers are not allowed")
		}
		if block.Type != "PUBLIC KEY" {
			return nil, fmt.Errorf("unsupported PEM block type %q", block.Type)
		}
		parsed, err := x509.ParsePKIXPublicKey(block.Bytes)
		if err != nil {
			return nil, fmt.Errorf("invalid public key: %w", err)
		}
		key, ok := parsed.(ed25519.PublicKey)
		if !ok || len(key) != ed25519.PublicKeySize {
			return nil, fmt.Errorf("public key is not Ed25519")
		}
		keys = append(keys, strings.TrimSpace(string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: block.Bytes}))))
		if len(keys) > 16 {
			return nil, fmt.Errorf("too many custom release public keys (maximum 16)")
		}
		remaining = bytes.TrimSpace(rest)
		if len(remaining) > 0 && !bytes.HasPrefix(remaining, []byte(blockHeader)) {
			return nil, fmt.Errorf("unexpected trailing data after PEM block")
		}
	}
	if len(keys) == 0 {
		return nil, fmt.Errorf("no public keys found")
	}
	return keys, nil
}

// LoadTrustedReleaseKeys returns the embedded/default trusted keys plus any
// keys from the fixed admin-managed protected key file. A missing custom file
// is allowed; an existing malformed, unsafe, unreadable or insecure file fails
// closed instead of silently falling back to the embedded key.
func LoadTrustedReleaseKeys() ([]string, error) {
	keys := make([]string, 0, len(TrustedReleasePublicKeys)+2)
	addKey := func(value string) {
		trimmed := strings.TrimSpace(value)
		if trimmed == "" {
			return
		}
		for _, existing := range keys {
			if strings.TrimSpace(existing) == trimmed {
				return
			}
		}
		keys = append(keys, trimmed)
	}
	for _, key := range TrustedReleasePublicKeys {
		addKey(key)
	}
	addKey(OfficialReleasePublicKeyPEM)
	if TrustedReleaseKeysPath != nil {
		path := strings.TrimSpace(TrustedReleaseKeysPath())
		if path != "" {
			if err := platform.RejectReparsePoints(path); err != nil {
				return nil, fmt.Errorf("custom release key file %s rejected: %w", path, err)
			}
			raw, err := platform.ReadProtectedFile(path, MaxCustomReleaseKeysBytes)
			if err != nil {
				if errors.Is(err, os.ErrNotExist) {
					return keys, nil
				}
				return nil, fmt.Errorf("custom release key file %s is unavailable or insecure: %w", path, err)
			}
			customKeys, parseErr := parseCustomReleaseKeys(raw)
			if parseErr != nil {
				return nil, fmt.Errorf("custom release key file %s is invalid: %w", path, parseErr)
			}
			for _, key := range customKeys {
				addKey(key)
			}
		}
	}
	if len(keys) == 0 {
		return nil, fmt.Errorf("no trusted release public key is configured")
	}
	return keys, nil
}

// TrustedReleaseKeys returns a copy of the currently trusted public keys or
// nil if the custom key file exists but is unsafe/malformed (fail closed).
func TrustedReleaseKeys() []string {
	keys, err := LoadTrustedReleaseKeys()
	if err != nil {
		return nil
	}
	return keys
}

// HasTrustedReleaseKeys reports whether trusted release keys load cleanly.
func HasTrustedReleaseKeys() bool {
	keys, err := LoadTrustedReleaseKeys()
	return err == nil && len(keys) > 0
}

// VerifiedRelease is the approved immutable release identity extracted from
// independently verified signed metadata.
type VerifiedRelease struct {
	Version         string
	Platform        string
	Arch            string
	Checksum        string
	SizeBytes       int64
	ProtocolVersion int
	Channel         string
	ArtifactName    string
	Kind            string // "manifest" or "catalog"
}

type legacyManifestEntry struct {
	Version         string `json:"version"`
	Platform        string `json:"platform,omitempty"`
	Arch            string `json:"arch"`
	Checksum        string `json:"checksum"`
	SizeBytes       int64  `json:"sizeBytes"`
	ProtocolVersion int    `json:"protocolVersion"`
	BuildTimestamp  int64  `json:"buildTimestamp"`
	Notes           any    `json:"notes,omitempty"`
	Channel         string `json:"channel,omitempty"`
	ArtifactFile    string `json:"artifactFile,omitempty"`
}

type catalogArtifact struct {
	Name         string `json:"name"`
	Platform     string `json:"platform"`
	Architecture string `json:"architecture"`
	Checksum     string `json:"checksum"`
	SizeBytes    int64  `json:"sizeBytes"`
}

type catalogEntry struct {
	Component     string            `json:"component"`
	Version       string            `json:"version"`
	Channel       string            `json:"channel,omitempty"`
	Platforms     []string          `json:"platforms,omitempty"`
	Architectures []string          `json:"architectures,omitempty"`
	Artifacts     []catalogArtifact `json:"artifacts"`
	ProtocolRange *struct {
		Minimum int `json:"minimum"`
		Maximum int `json:"maximum"`
	} `json:"protocolRange,omitempty"`
	RevokedAt any `json:"revokedAt,omitempty"`
}

// VerifiedReleaseMetadata is the result of signature and metadata validation.
type VerifiedReleaseMetadata struct {
	Kind     string
	Releases []VerifiedRelease
}

// VerifySignedReleaseMetadata verifies a signed legacy manifest or signed
// release-catalog envelope against trustedKeys (or the embedded official keys
// when trustedKeys is empty) and returns the validated release identities.
func VerifySignedReleaseMetadata(raw []byte, trustedKeys []string, expectedVersion, platformName, arch string) (VerifiedReleaseMetadata, error) {
	if len(raw) == 0 {
		return VerifiedReleaseMetadata{}, fmt.Errorf("release metadata is empty")
	}
	if len(raw) > MaxMetadataBytes {
		return VerifiedReleaseMetadata{}, fmt.Errorf("release metadata exceeds %d bytes", MaxMetadataBytes)
	}
	if len(trustedKeys) == 0 {
		loadedKeys, loadErr := LoadTrustedReleaseKeys()
		if loadErr != nil {
			return VerifiedReleaseMetadata{}, loadErr
		}
		trustedKeys = loadedKeys
	}
	if len(trustedKeys) == 0 {
		return VerifiedReleaseMetadata{}, fmt.Errorf("no trusted release public key is configured")
	}
	if err := ValidateUpdatePlatform(platformName, arch); err != nil {
		return VerifiedReleaseMetadata{}, err
	}

	rootTokens, err := decodeTopLevelObject(raw)
	if err != nil {
		return VerifiedReleaseMetadata{}, fmt.Errorf("invalid release metadata: %w", err)
	}
	signatureText, err := extractStringField(rootTokens, "signature")
	if err != nil || strings.TrimSpace(signatureText) == "" {
		return VerifiedReleaseMetadata{}, fmt.Errorf("release metadata is unsigned")
	}
	signature, err := base64.StdEncoding.DecodeString(strings.TrimSpace(signatureText))
	if err != nil || len(signature) != ed25519.SignatureSize {
		return VerifiedReleaseMetadata{}, fmt.Errorf("release metadata signature is invalid")
	}

	if _, hasPayload := rootTokens.raw["payload"]; hasPayload {
		compactPayload, err := compactRawJSON(rootTokens.raw["payload"])
		if err != nil {
			return VerifiedReleaseMetadata{}, fmt.Errorf("invalid release catalog payload")
		}
		if err := verifyEd25519(compactPayload, signature, trustedKeys); err != nil {
			return VerifiedReleaseMetadata{}, err
		}
		var payload struct {
			SchemaVersion int            `json:"schemaVersion"`
			Releases      []catalogEntry `json:"releases"`
		}
		if err := json.Unmarshal(rootTokens.raw["payload"], &payload); err != nil {
			return VerifiedReleaseMetadata{}, fmt.Errorf("invalid release catalog payload")
		}
		if payload.SchemaVersion != 1 {
			return VerifiedReleaseMetadata{}, fmt.Errorf("unsupported release catalog schema version")
		}
		releases, err := selectCatalogRelease(payload.Releases, expectedVersion, platformName, arch)
		if err != nil {
			return VerifiedReleaseMetadata{}, err
		}
		return VerifiedReleaseMetadata{Kind: "catalog", Releases: releases}, nil
	}

	releasesRaw, hasReleases := rootTokens.raw["releases"]
	if !hasReleases {
		return VerifiedReleaseMetadata{}, fmt.Errorf("release metadata is missing releases or payload")
	}
	compactReleases, err := compactRawJSON(releasesRaw)
	if err != nil {
		return VerifiedReleaseMetadata{}, fmt.Errorf("invalid release manifest releases")
	}
	if err := verifyEd25519(compactReleases, signature, trustedKeys); err != nil {
		return VerifiedReleaseMetadata{}, err
	}
	var entries []legacyManifestEntry
	if err := json.Unmarshal(releasesRaw, &entries); err != nil {
		return VerifiedReleaseMetadata{}, fmt.Errorf("invalid release manifest entries")
	}
	releases, err := selectManifestRelease(entries, expectedVersion, platformName, arch)
	if err != nil {
		return VerifiedReleaseMetadata{}, err
	}
	return VerifiedReleaseMetadata{Kind: "manifest", Releases: releases}, nil
}

// SelectVerifiedRelease verifies signed metadata and returns the single
// approved release matching the requested identity.
func SelectVerifiedRelease(raw []byte, trustedKeys []string, request UpdateRequest) (VerifiedRelease, VerifiedReleaseMetadata, error) {
	metadata, err := VerifySignedReleaseMetadata(raw, trustedKeys, request.Version, request.Platform, request.Arch)
	if err != nil {
		return VerifiedRelease{}, metadata, err
	}
	if len(metadata.Releases) == 0 {
		return VerifiedRelease{}, metadata, fmt.Errorf("signed metadata does not contain the requested release")
	}
	release := metadata.Releases[0]
	if release.Version != request.Version {
		return VerifiedRelease{}, metadata, fmt.Errorf("signed metadata version does not match the request")
	}
	if release.Platform != request.Platform || release.Arch != request.Arch {
		return VerifiedRelease{}, metadata, fmt.Errorf("signed metadata platform or architecture does not match the request")
	}
	if release.Checksum != request.Checksum {
		return VerifiedRelease{}, metadata, fmt.Errorf("signed metadata checksum does not match the request")
	}
	if release.SizeBytes <= 0 || release.SizeBytes > MaxArtifactBytes {
		return VerifiedRelease{}, metadata, fmt.Errorf("signed metadata artifact size is invalid")
	}
	if release.ProtocolVersion != 1 {
		return VerifiedRelease{}, metadata, fmt.Errorf("release protocol version is incompatible")
	}
	return release, metadata, nil
}

func selectManifestRelease(entries []legacyManifestEntry, expectedVersion, platformName, arch string) ([]VerifiedRelease, error) {
	var releases []VerifiedRelease
	seen := 0
	for _, entry := range entries {
		entryPlatform := entry.Platform
		if entryPlatform == "" {
			entryPlatform = "linux"
		}
		if entryPlatform != platformName || entry.Arch != arch {
			continue
		}
		if expectedVersion != "" && entry.Version != expectedVersion {
			continue
		}
		seen++
		if seen > 1 {
			return nil, fmt.Errorf("signed metadata contains duplicate matching releases")
		}
		release, err := validateVerifiedRelease(VerifiedRelease{
			Version:         entry.Version,
			Platform:        entryPlatform,
			Arch:            entry.Arch,
			Checksum:        strings.ToLower(entry.Checksum),
			SizeBytes:       entry.SizeBytes,
			ProtocolVersion: entry.ProtocolVersion,
			Channel:         entry.Channel,
			ArtifactName:    entry.ArtifactFile,
			Kind:            "manifest",
		})
		if err != nil {
			return nil, err
		}
		releases = append(releases, release)
	}
	return releases, nil
}

func selectCatalogRelease(entries []catalogEntry, expectedVersion, platformName, arch string) ([]VerifiedRelease, error) {
	var releases []VerifiedRelease
	seen := 0
	for _, entry := range entries {
		if entry.Component != "agent" || entry.RevokedAt != nil {
			continue
		}
		if entry.Version != expectedVersion {
			continue
		}
		if entry.ProtocolRange == nil {
			return nil, fmt.Errorf("release catalog entry is missing protocol compatibility metadata")
		}
		if entry.ProtocolRange.Minimum > 1 || entry.ProtocolRange.Maximum < 1 {
			return nil, fmt.Errorf("release protocol range is incompatible")
		}
		for _, artifact := range entry.Artifacts {
			if artifact.Platform != platformName || artifact.Architecture != arch {
				continue
			}
			seen++
			if seen > 1 {
				return nil, fmt.Errorf("signed metadata contains duplicate matching artifacts")
			}
			release, err := validateVerifiedRelease(VerifiedRelease{
				Version:         entry.Version,
				Platform:        artifact.Platform,
				Arch:            artifact.Architecture,
				Checksum:        strings.ToLower(artifact.Checksum),
				SizeBytes:       artifact.SizeBytes,
				ProtocolVersion: 1,
				Channel:         entry.Channel,
				ArtifactName:    artifact.Name,
				Kind:            "catalog",
			})
			if err != nil {
				return nil, err
			}
			releases = append(releases, release)
		}
	}
	return releases, nil
}

func validateVerifiedRelease(release VerifiedRelease) (VerifiedRelease, error) {
	if !semverPattern.MatchString(release.Version) {
		return release, fmt.Errorf("signed metadata release version is invalid")
	}
	if err := ValidateUpdatePlatform(release.Platform, release.Arch); err != nil {
		return release, err
	}
	if !checksumPattern.MatchString(release.Checksum) {
		return release, fmt.Errorf("signed metadata checksum is invalid")
	}
	if release.SizeBytes <= 0 || release.SizeBytes > MaxArtifactBytes {
		return release, fmt.Errorf("signed metadata artifact size is invalid")
	}
	if release.ProtocolVersion != 1 {
		return release, fmt.Errorf("release protocol version is incompatible")
	}
	if release.ArtifactName != "" && (strings.ContainsAny(release.ArtifactName, `/\`) || strings.Contains(release.ArtifactName, "..")) {
		return release, fmt.Errorf("signed metadata artifact name is invalid")
	}
	return release, nil
}

func verifyEd25519(message, signature []byte, keys []string) error {
	verified := false
	var lastErr error
	for _, keyText := range keys {
		keyText = strings.TrimSpace(strings.ReplaceAll(keyText, `\n`, "\n"))
		if keyText == "" {
			continue
		}
		key, err := parseEd25519PublicKey(keyText)
		if err != nil {
			lastErr = err
			continue
		}
		if ed25519.Verify(key, message, signature) {
			verified = true
			break
		}
		lastErr = fmt.Errorf("signature verification failed")
	}
	if !verified {
		if lastErr != nil {
			return fmt.Errorf("release metadata signature invalid: %w", lastErr)
		}
		return fmt.Errorf("release metadata signature invalid")
	}
	return nil
}

func parseEd25519PublicKey(text string) (ed25519.PublicKey, error) {
	block, _ := pem.Decode([]byte(text))
	if block == nil {
		return nil, fmt.Errorf("invalid public key PEM")
	}
	parsed, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("invalid public key")
	}
	key, ok := parsed.(ed25519.PublicKey)
	if !ok || len(key) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("public key is not an Ed25519 key")
	}
	return key, nil
}

type topLevelObject struct {
	raw map[string]json.RawMessage
}

func decodeTopLevelObject(raw []byte) (topLevelObject, error) {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	token, err := decoder.Token()
	if err != nil {
		return topLevelObject{}, err
	}
	delim, ok := token.(json.Delim)
	if !ok || delim != '{' {
		return topLevelObject{}, fmt.Errorf("metadata must be a JSON object")
	}
	result := topLevelObject{raw: map[string]json.RawMessage{}}
	for decoder.More() {
		keyToken, err := decoder.Token()
		if err != nil {
			return topLevelObject{}, err
		}
		key, ok := keyToken.(string)
		if !ok {
			return topLevelObject{}, fmt.Errorf("invalid object key")
		}
		if _, duplicate := result.raw[key]; duplicate {
			return topLevelObject{}, fmt.Errorf("duplicate JSON property %q", key)
		}
		var value json.RawMessage
		if err := decoder.Decode(&value); err != nil {
			return topLevelObject{}, err
		}
		result.raw[key] = value
	}
	if _, err := decoder.Token(); err != nil {
		return topLevelObject{}, err
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		return topLevelObject{}, fmt.Errorf("trailing data")
	}
	return result, nil
}

func extractStringField(object topLevelObject, name string) (string, error) {
	raw, ok := object.raw[name]
	if !ok {
		return "", fmt.Errorf("missing field %s", name)
	}
	var value string
	if err := json.Unmarshal(raw, &value); err != nil {
		return "", err
	}
	return value, nil
}

func compactRawJSON(raw json.RawMessage) ([]byte, error) {
	var buffer bytes.Buffer
	if err := json.Compact(&buffer, raw); err != nil {
		return nil, err
	}
	return buffer.Bytes(), nil
}
