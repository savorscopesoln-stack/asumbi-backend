package main

import (
	"archive/zip"
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	_ "embed"
)

const version = "1.0.0"
const magic = "DORAVO-SCHOOL-LAN-CONFIG-V1\n"
const maxEnvelope = 64 * 1024

//go:embed public-key.txt
var publicText string

//go:embed assets/node.exe.gz
var nodeGzip []byte

//go:embed assets/node.sha256
var nodeHash string

//go:embed assets/payload.zip
var payloadZip []byte

var tenantRE = regexp.MustCompile(`^[a-z0-9_-]{1,50}$`)
var tokenRE = regexp.MustCompile(`(?i)^[a-f0-9]{32,128}$`)
var downloadRE = regexp.MustCompile(`(?i)^[a-z0-9-]{16,64}$`)

type envelope struct {
	V         int    `json:"v"`
	KeyID     string `json:"key_id"`
	Payload   string `json:"payload"`
	Signature string `json:"signature"`
}

type config struct {
	V               int    `json:"v"`
	Tenant          string `json:"tenant_key"`
	School          string `json:"school_name"`
	API             string `json:"api_url"`
	Token           string `json:"sync_token"`
	Password        string `json:"operator_password"`
	SchoolWide      bool   `json:"school_wide"`
	DeviceID        int    `json:"device_id"`
	DownloadID      string `json:"download_id"`
	IssuedAt        string `json:"issued_at"`
	TemplateVersion string `json:"template_version"`
}

func keyID(key ed25519.PublicKey) string { h := sha256.Sum256(key); return hex.EncodeToString(h[:8]) }
func publicKey() (ed25519.PublicKey, error) {
	b, err := hex.DecodeString(strings.TrimSpace(publicText))
	if err != nil || len(b) != ed25519.PublicKeySize {
		return nil, errors.New("invalid Doravo public key")
	}
	return ed25519.PublicKey(b), nil
}
func verify(raw []byte, key ed25519.PublicKey) (config, error) {
	var e envelope
	if err := json.Unmarshal(raw, &e); err != nil || e.V != 1 || e.KeyID != keyID(key) {
		return config{}, errors.New("invalid Doravo school-server configuration signature")
	}
	body, err := base64.RawURLEncoding.DecodeString(e.Payload)
	if err != nil || len(body) > maxEnvelope {
		return config{}, errors.New("invalid Doravo school-server configuration")
	}
	sig, err := base64.RawURLEncoding.DecodeString(e.Signature)
	if err != nil || len(sig) != ed25519.SignatureSize || !ed25519.Verify(key, body, sig) {
		return config{}, errors.New("invalid Doravo school-server configuration signature")
	}
	var c config
	if err := json.Unmarshal(body, &c); err != nil {
		return config{}, errors.New("invalid Doravo school-server configuration")
	}
	if err := validate(c); err != nil {
		return config{}, err
	}
	return c, nil
}
func validate(c config) error {
	if c.V != 1 || !tenantRE.MatchString(c.Tenant) || !c.SchoolWide || c.DeviceID < 1 || !tokenRE.MatchString(c.Token) || len(c.Password) < 12 || len(c.Password) > 128 || utf8.RuneCountInString(c.School) > 200 || !downloadRE.MatchString(c.DownloadID) {
		return errors.New("invalid Doravo school-server configuration")
	}
	if _, err := time.Parse(time.RFC3339, c.IssuedAt); err != nil {
		return errors.New("invalid Doravo school-server issue date")
	}
	u, err := url.Parse(c.API)
	if err != nil || u.Scheme != "https" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || !strings.HasSuffix(u.Path, "/api") {
		return errors.New("the Doravo cloud API must be HTTPS and end in /api")
	}
	return nil
}
func readConfig(file string) ([]byte, error) {
	f, err := os.Open(file)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if st.Size() < int64(len(magic)+8) {
		return nil, nil
	}
	size := int64(maxEnvelope + len(magic) + 8)
	if size > st.Size() {
		size = st.Size()
	}
	buf := make([]byte, size)
	if _, err := f.ReadAt(buf, st.Size()-size); err != nil && err != io.EOF {
		return nil, err
	}
	if !bytes.HasSuffix(buf, []byte(magic)) {
		return nil, nil
	}
	n := binary.BigEndian.Uint64(buf[len(buf)-len(magic)-8 : len(buf)-len(magic)])
	if n < 1 || n > maxEnvelope || n > uint64(len(buf)-len(magic)-8) {
		return nil, errors.New("the school configuration in this executable is damaged")
	}
	return append([]byte(nil), buf[len(buf)-len(magic)-8-int(n):len(buf)-len(magic)-8]...), nil
}
func hashFile(file string) (string, error) {
	f, err := os.Open(file)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
func atomicFile(file string, data io.Reader) error {
	if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(file), ".doravo-*")
	if err != nil {
		return err
	}
	temp := f.Name()
	defer os.Remove(temp)
	if _, err := io.Copy(f, data); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Chmod(temp, 0700); err != nil {
		return err
	}
	return os.Rename(temp, file)
}
func ensureNode(dir string) (string, error) {
	file := filepath.Join(dir, "node.exe")
	expected := strings.TrimSpace(nodeHash)
	if got, err := hashFile(file); err == nil && got == expected {
		return file, nil
	}
	gz, err := gzip.NewReader(bytes.NewReader(nodeGzip))
	if err != nil {
		return "", err
	}
	defer gz.Close()
	if err := atomicFile(file, gz); err != nil {
		return "", err
	}
	if got, err := hashFile(file); err != nil || got != expected {
		return "", errors.New("the embedded Node.js runtime failed its integrity check")
	}
	return file, nil
}
func safeName(name string) bool {
	if name == "" || strings.Contains(name, "\\") || strings.HasPrefix(name, "/") || strings.Contains(name, ":") {
		return false
	}
	for _, part := range strings.Split(name, "/") {
		if part == ".." || part == "." || part == "" {
			return false
		}
	}
	return true
}
func extractPayload(dir string) error {
	zr, err := zip.NewReader(bytes.NewReader(payloadZip), int64(len(payloadZip)))
	if err != nil {
		return err
	}
	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		if !safeName(f.Name) || f.Mode()&os.ModeSymlink != 0 {
			return errors.New("invalid embedded school-server asset path")
		}
		if f.UncompressedSize64 > 20*1024*1024 {
			return errors.New("embedded school-server asset is too large")
		}
		r, err := f.Open()
		if err != nil {
			return err
		}
		target := filepath.Join(dir, filepath.FromSlash(f.Name))
		err = atomicFile(target, io.LimitReader(r, 20*1024*1024+1))
		r.Close()
		if err != nil {
			return err
		}
	}
	return nil
}
func paths(c config) (string, string, error) {
	base, err := os.UserCacheDir()
	if err != nil {
		return "", "", err
	}
	root := filepath.Join(base, "Doravo", "SchoolServer", c.Tenant)
	data := os.Getenv("SCHOOL_DATA_DIR")
	if data == "" {
		data = filepath.Join(root, "data")
	}
	return filepath.Join(root, "runtime-v1"), data, nil
}
func filteredEnv() []string {
	out := []string{}
	for _, v := range os.Environ() {
		k, _, _ := strings.Cut(v, "=")
		switch strings.ToUpper(k) {
		case "DORAVO_SCHOOL_CONFIG", "SCHOOL_ADMIN_PASSWORD", "SYNC_API_URL", "SYNC_TENANT_KEY", "SYNC_TOKEN", "NODE_OPTIONS", "NODE_PATH":
			continue
		}
		out = append(out, v)
	}
	return out
}
func port() (int, error) {
	p := 8443
	if v := os.Getenv("SCHOOL_PORT"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 65535 {
			return 0, errors.New("SCHOOL_PORT must be between 1 and 65535")
		}
		p = n
	}
	return p, nil
}
func openBrowser(url string) {
	if runtime.GOOS == "windows" {
		_ = exec.Command("rundll32", "url.dll,FileProtocolHandler", url).Start()
	}
}
func waitPort(p int, done <-chan error) error {
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case err := <-done:
			if err != nil {
				return err
			}
			return errors.New("the school server stopped before it was ready")
		default:
		}
		c, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(p)), 300*time.Millisecond)
		if err == nil {
			c.Close()
			return nil
		}
		time.Sleep(250 * time.Millisecond)
	}
	return errors.New("the school server did not start on its configured port; check the console and firewall")
}
func run(args []string) error {
	if len(args) > 0 && args[0] == "--version" {
		fmt.Printf("Doravo School Server %s (Windows x64; Node.js v24.24.0)\n", version)
		return nil
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	raw, err := readConfig(exe)
	if err != nil {
		return err
	}
	if raw == nil {
		return errors.New("this is the Doravo template, not a school executable; download the configured EXE from your school's Doravo admin account")
	}
	key, err := publicKey()
	if err != nil {
		return err
	}
	c, err := verify(raw, key)
	if err != nil {
		return err
	}
	if len(args) > 0 && args[0] == "--verify" {
		fmt.Printf("Verified Doravo school: %s (%s), device %d\n", c.School, c.Tenant, c.DeviceID)
		return nil
	}
	if len(args) > 0 && args[0] == "--show-password" {
		fmt.Println(c.Password)
		return nil
	}
	if runtime.GOOS != "windows" {
		return errors.New("this executable is for Windows 10/11 x64; use the Node source kit on this operating system")
	}
	root, data, err := paths(c)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(data, 0700); err != nil {
		return err
	}
	fmt.Printf("Doravo School Server %s — %s (%s)\n", version, c.School, c.Tenant)
	fmt.Println("Preparing the bundled Node.js runtime; no installation or internet is required to start.")
	node, err := ensureNode(root)
	if err != nil {
		return err
	}
	if err := extractPayload(root); err != nil {
		return err
	}
	if len(args) > 0 && args[0] == "--extract-only" {
		fmt.Printf("Runtime ready: %s\nData: %s\n", root, data)
		return nil
	}
	p, err := port()
	if err != nil {
		return err
	}
	cmd := exec.Command(node, filepath.Join(root, "server.js"))
	cmd.Dir = root
	cmd.Env = append(filteredEnv(), "DORAVO_SCHOOL_CONFIG="+base64.RawURLEncoding.EncodeToString(raw), "SCHOOL_DATA_DIR="+data)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	cmd.Stdin = os.Stdin
	if err := cmd.Start(); err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	if err := waitPort(p, done); err != nil {
		_ = cmd.Process.Kill()
		return err
	}
	fmt.Printf("Operator console: https://127.0.0.1:%d/operator\nData: %s\nKeep this window open during exams. Ctrl+C stops the server.\n", p, data)
	if !(len(args) > 0 && args[0] == "--no-browser") {
		openBrowser(fmt.Sprintf("https://127.0.0.1:%d/operator", p))
	}
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt)
	defer signal.Stop(sig)
	select {
	case err := <-done:
		return err
	case <-sig:
		_ = cmd.Process.Kill()
		<-done
		fmt.Println("Doravo school server stopped.")
		return nil
	}
}
func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "Doravo:", err)
		if runtime.GOOS == "windows" && len(os.Args) == 1 {
			fmt.Println("Press Enter to close...")
			_, _ = bufio.NewReader(os.Stdin).ReadString('\n')
		}
		os.Exit(1)
	}
}
