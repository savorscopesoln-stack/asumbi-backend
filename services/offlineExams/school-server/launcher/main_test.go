package main

import (
	"archive/zip"
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func signed(t *testing.T, c config, key ed25519.PrivateKey) []byte {
	t.Helper()
	b, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	pub := key.Public().(ed25519.PublicKey)
	e := envelope{V: 1, KeyID: keyID(pub), Payload: base64.RawURLEncoding.EncodeToString(b), Signature: base64.RawURLEncoding.EncodeToString(ed25519.Sign(key, b))}
	out, err := json.Marshal(e)
	if err != nil {
		t.Fatal(err)
	}
	return out
}
func fixture() config {
	return config{V: 1, Tenant: "school_a", School: "School A", API: "https://cloud.example/api", Token: strings.Repeat("a", 48), Password: "operator-password-123", SchoolWide: true, DeviceID: 7, DownloadID: "12345678-1234-1234-1234-123456789abc", IssuedAt: time.Now().UTC().Format(time.RFC3339), TemplateVersion: "1.0.0"}
}
func TestSignedConfigAndTail(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	raw := signed(t, fixture(), priv)
	c, err := verify(raw, pub)
	if err != nil || c.Tenant != "school_a" {
		t.Fatalf("verify: %+v %v", c, err)
	}
	file := filepath.Join(t.TempDir(), "school.exe")
	base := []byte("MZ-DORAVO-TEMPLATE")
	if err := os.WriteFile(file, base, 0600); err != nil {
		t.Fatal(err)
	}
	if got, err := readConfig(file); err != nil || got != nil {
		t.Fatalf("generic: %q %v", got, err)
	}
	f, err := os.OpenFile(file, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	n := make([]byte, 8)
	binary.BigEndian.PutUint64(n, uint64(len(raw)))
	if _, err = f.Write(append(append(raw, n...), []byte(magic)...)); err != nil {
		t.Fatal(err)
	}
	f.Close()
	got, err := readConfig(file)
	if err != nil || !bytes.Equal(got, raw) {
		t.Fatalf("tail: %q %v", got, err)
	}
	var e envelope
	_ = json.Unmarshal(raw, &e)
	e.Payload = base64.RawURLEncoding.EncodeToString([]byte(`{"tenant_key":"school_b"}`))
	bad, _ := json.Marshal(e)
	if _, err := verify(bad, pub); err == nil {
		t.Fatal("tampering accepted")
	}
}
func TestWrongKeyAndUnsafeConfig(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	_, other, _ := ed25519.GenerateKey(rand.Reader)
	raw := signed(t, fixture(), priv)
	if _, err := verify(raw, other.Public().(ed25519.PublicKey)); err == nil {
		t.Fatal("wrong key accepted")
	}
	c := fixture()
	c.Tenant = "../school_b"
	if err := validate(c); err == nil {
		t.Fatal("unsafe tenant accepted")
	}
	c = fixture()
	c.API = "http://cloud.example/api"
	if err := validate(c); err == nil {
		t.Fatal("HTTP accepted")
	}
	c = fixture()
	c.SchoolWide = false
	if err := validate(c); err == nil {
		t.Fatal("unbound config accepted")
	}
	c = fixture()
	c.School = strings.Repeat("🙂", 200)
	if err := validate(c); err != nil {
		t.Fatalf("Unicode school name: %v", err)
	}
	c.School = strings.Repeat("🙂", 201)
	if err := validate(c); err == nil {
		t.Fatal("overlong Unicode school name accepted")
	}
	if keyID(pub) == "" {
		t.Fatal("key id empty")
	}
}
func TestBundledAssets(t *testing.T) {
	if len(nodeGzip) < 1024 || strings.TrimSpace(nodeHash) != "48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e" {
		t.Fatal("Node runtime missing or wrong version")
	}
	zr, err := zip.NewReader(bytes.NewReader(payloadZip), int64(len(payloadZip)))
	if err != nil {
		t.Fatal(err)
	}
	names := map[string]bool{}
	for _, f := range zr.File {
		names[f.Name] = true
	}
	for _, n := range []string{"server.js", "license.js", "public-key.txt", "public/student.js", "public/operator.js", "public/face/face-api.min.js", "public/face/tiny_face_detector_model-shard1", "LICENSE-NODE.txt"} {
		if !names[n] {
			t.Fatalf("missing %s", n)
		}
	}
	if safeName("../evil") || safeName("C:/evil") || !safeName("public/student.js") {
		t.Fatal("unsafe path handling")
	}
}
