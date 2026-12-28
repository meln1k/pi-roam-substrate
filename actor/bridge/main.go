// pi-env-bridge runs inside a Substrate actor and serves pi-env's daemon to Pi
// Roam through atenet-router, which carries only HTTP: a client upgrades
// `GET /pi-env` (Upgrade: websocket, the upgrade the router passes) with the
// daemon's token in `X-Pi-Env-Token`, and after `101 Switching Protocols` the
// connection is the daemon's stdin and stdout:
//
//	client -> pi-env frames (the daemon's stdin)
//	bridge <- the daemon's stdout: "PI-ENV <token>\n", then frames
//
// The bytes after the upgrade are pi-env's own framing, not WebSocket frames:
// the router forwards an upgraded stream as opaque bytes. Each connection
// starts its own `pi-env serve --token <token>`; closing the connection closes
// the daemon's stdin, which ends its work except kept terminals, as over SSH.
// `GET /readyz` answers the actor template's wakeup probe.
//
// The token is pi-env's check that a stream is the one its client started, not
// a credential: any well-formed token starts a daemon. Who may connect at all is
// Substrate's to decide (the router's SPIFFE ingress allowlist and the
// atespace's access policy). With -user, the bridge (root, for port 80) starts
// each daemon as that user, in its home, which it owns.
package main

import (
	"crypto/sha1"
	"encoding/base64"
	"flag"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"os/user"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var tokenPattern = regexp.MustCompile(`^[0-9a-f]{16,128}$`)

func main() {
	listen := flag.String("listen", ":80", "address of the HTTP listener")
	daemon := flag.String("daemon", "/usr/local/bin/pi-env", "the pi-env daemon")
	name := flag.String("user", "", "the user each daemon runs as (default: the bridge's)")
	flag.Parse()

	as, err := account(*name)
	if err != nil {
		log.Fatalf("pi-env-bridge: %v", err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "ok\n") })
	mux.HandleFunc("GET /pi-env", func(w http.ResponseWriter, r *http.Request) { serve(w, r, *daemon, as) })
	server := &http.Server{Addr: *listen, Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	log.Printf("pi-env-bridge: listening on %s", *listen)
	log.Fatal(server.ListenAndServe())
}

// runAs is who a daemon runs as: nil credential for the bridge's own user.
type runAs struct {
	credential *syscall.Credential
	name, home string
}

// account looks `name` up and gives it its home (the actor's durable volume,
// made by Substrate as root); "" is the bridge's own user and $HOME.
func account(name string) (runAs, error) {
	if name == "" {
		return runAs{home: os.Getenv("HOME")}, nil
	}
	u, err := user.Lookup(name)
	if err != nil {
		return runAs{}, err
	}
	uid, _ := strconv.ParseUint(u.Uid, 10, 32)
	gid, _ := strconv.ParseUint(u.Gid, 10, 32)
	if err := os.MkdirAll(u.HomeDir, 0o755); err != nil {
		return runAs{}, err
	}
	if err := os.Chown(u.HomeDir, int(uid), int(gid)); err != nil {
		return runAs{}, err
	}
	return runAs{credential: &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid)}, name: name, home: u.HomeDir}, nil
}

func serve(w http.ResponseWriter, r *http.Request, daemon string, as runAs) {
	token := r.Header.Get("X-Pi-Env-Token")
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") || !tokenPattern.MatchString(token) {
		http.Error(w, "upgrade with a pi-env token", http.StatusBadRequest)
		return
	}
	conn, buffered, err := http.NewResponseController(w).Hijack()
	if err != nil {
		log.Printf("%s: hijack: %v", r.RemoteAddr, err)
		return
	}
	defer conn.Close()
	accept := sha1.Sum([]byte(r.Header.Get("Sec-WebSocket-Key") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	io.WriteString(conn, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"+
		"Sec-WebSocket-Accept: "+base64.StdEncoding.EncodeToString(accept[:])+"\r\n\r\n")

	cmd := exec.Command(daemon, "serve", "--token", token)
	cmd.Dir = as.home
	if as.credential != nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: as.credential}
		cmd.Env = append(os.Environ(), "HOME="+as.home, "USER="+as.name, "LOGNAME="+as.name)
	}
	cmd.Stdin = buffered.Reader // reads the connection, after what arrived with the upgrade
	cmd.Stdout = conn
	cmd.Stderr = os.Stderr
	// The stdin copy blocks on the connection; once the daemon exits, stop it
	// so the connection closes and the client sees the end.
	cmd.WaitDelay = 2 * time.Second
	if err := cmd.Start(); err != nil {
		log.Printf("%s: start daemon: %v", r.RemoteAddr, err)
		return
	}
	log.Printf("%s: daemon %d started", r.RemoteAddr, cmd.Process.Pid)
	err = cmd.Wait()
	log.Printf("%s: daemon %d ended: %v", r.RemoteAddr, cmd.Process.Pid, err)
}
