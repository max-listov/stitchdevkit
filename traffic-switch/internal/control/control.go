// Package control serves the switch's control contract: HTTP with JSON bodies over a unix socket
// whose owner, group and mode are set explicitly. Every path carries the protocol version.
package control

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"os"
	"os/user"
	"strconv"
	"time"

	"trafficswitch/internal/observe"
	"trafficswitch/internal/traffic"
	"trafficswitch/internal/wire"
)

// maxBody bounds a request body; a whole state of a node's services fits well inside it.
const maxBody = 1 << 20

// Socket says where the control socket lives and who may use it.
type Socket struct {
	Path  string
	Group string
	Mode  os.FileMode
}

// Listen opens the control socket. A socket left by a process that is gone is replaced; any
// other file at the path is refused. The socket gets the declared mode and, when named, the group.
func Listen(s Socket) (net.Listener, error) {
	if info, err := os.Lstat(s.Path); err == nil {
		if info.Mode().Type() != fs.ModeSocket {
			return nil, fmt.Errorf("control path %s exists and is not a socket", s.Path)
		}
		if err := os.Remove(s.Path); err != nil {
			return nil, err
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: s.Path, Net: "unix"})
	if err != nil {
		return nil, err
	}
	// The socket outlives this process: a successor serves the same one after a handover.
	listener.SetUnlinkOnClose(false)
	if err := own(s); err != nil {
		listener.Close()
		return nil, err
	}
	return listener, nil
}

func own(s Socket) error {
	if s.Group != "" {
		group, err := user.LookupGroup(s.Group)
		if err != nil {
			return fmt.Errorf("control group %q: %w", s.Group, err)
		}
		gid, err := strconv.Atoi(group.Gid)
		if err != nil {
			return err
		}
		if err := os.Chown(s.Path, -1, gid); err != nil {
			return err
		}
	}
	return os.Chmod(s.Path, s.Mode)
}

// Identity is what the status snapshot says about the process itself.
type Identity struct {
	Version   string
	PID       int
	StartedAt time.Time
	Listen    string
}

// Handover starts the successor on this process's sockets; nil where the process cannot.
type Handover func() (wire.HandoverResult, error)

// Handler is the control contract over the router.
func Handler(router *traffic.Router, identity Identity, handover Handover) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/status", func(w http.ResponseWriter, r *http.Request) {
		rawIncludeOwner := r.URL.Query().Get("includeOwner")
		includeOwner := rawIncludeOwner == "1" || rawIncludeOwner == "true"
		reply(w, http.StatusOK, wire.Snapshot{
			Schema:          wire.StatusSchema,
			Version:         identity.Version,
			PID:             identity.PID,
			StartedAt:       identity.StartedAt.UTC().Format(time.RFC3339Nano),
			Listen:          identity.Listen,
			StateUnreadable: router.Unreadable(),
			Services:        router.StatusWithOptions(includeOwner),
		})
	})
	mux.HandleFunc("GET /v1/requests", func(w http.ResponseWriter, r *http.Request) {
		q, refusal := parseRequestsQuery(r)
		if refusal != nil {
			refuse(w, refusal)
			return
		}
		reply(w, http.StatusOK, router.Requests(q))
	})
	mux.HandleFunc("GET /v1/metrics", func(w http.ResponseWriter, r *http.Request) {
		windowMinutes, refusal := parseMetricsWindow(r)
		if refusal != nil {
			refuse(w, refusal)
			return
		}
		reply(w, http.StatusOK, router.Metrics(time.Now(), windowMinutes))
	})
	mux.HandleFunc("PUT /v1/state", func(w http.ResponseWriter, r *http.Request) {
		var body wire.ReplaceRequest
		if decode(w, r, &body) {
			finish(w, func() (any, error) { return router.Replace(body) })
		}
	})
	if handover != nil {
		mux.HandleFunc("POST /v1/handover", func(w http.ResponseWriter, r *http.Request) {
			var body wire.HandoverRequest
			if decode(w, r, &body) {
				finish(w, func() (any, error) { return handover() })
			}
		})
	}
	mux.HandleFunc("POST /v1/services/{name}/deploy", func(w http.ResponseWriter, r *http.Request) {
		var body wire.DeployRequest
		if decode(w, r, &body) {
			finish(w, func() (any, error) { return router.Deploy(r.Context(), r.PathValue("name"), body) })
		}
	})
	mux.HandleFunc("POST /v1/services/{name}/pause", func(w http.ResponseWriter, r *http.Request) {
		var body wire.PauseRequest
		if decode(w, r, &body) {
			finish(w, func() (any, error) { return router.Pause(r.PathValue("name"), body) })
		}
	})
	mux.HandleFunc("POST /v1/services/{name}/resume", func(w http.ResponseWriter, r *http.Request) {
		var body wire.ResumeRequest
		if decode(w, r, &body) {
			finish(w, func() (any, error) { return router.Resume(r.Context(), r.PathValue("name"), body) })
		}
	})
	mux.HandleFunc("POST /v1/services/{name}/remove", func(w http.ResponseWriter, r *http.Request) {
		var body wire.RemoveRequest
		if decode(w, r, &body) {
			finish(w, func() (any, error) { return router.Remove(r.PathValue("name"), body) })
		}
	})
	mux.HandleFunc("POST /v1/services/{name}/rename", func(w http.ResponseWriter, r *http.Request) {
		var body wire.RenameRequest
		if decode(w, r, &body) {
			finish(w, func() (any, error) { return router.Rename(r.PathValue("name"), body) })
		}
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		refuse(w, &traffic.Refusal{
			Code: "unknown-operation", Status: http.StatusNotFound,
			Message: fmt.Sprintf("%s %s is not an operation of protocol v1", r.Method, r.URL.Path),
			Action:  "use GET /v1/status, GET /v1/requests, GET /v1/metrics, PUT /v1/state, POST /v1/handover or POST /v1/services/{name}/{deploy|pause|resume|remove|rename}",
		})
	})
	return mux
}

func parseRequestsQuery(r *http.Request) (observe.RequestQuery, *traffic.Refusal) {
	values := r.URL.Query()
	q := observe.RequestQuery{
		Epoch:      values.Get("epoch"),
		Service:    values.Get("service"),
		Host:       values.Get("host"),
		Method:     values.Get("method"),
		PathPrefix: values.Get("pathPrefix"),
	}
	if raw := values.Get("statusClass"); raw != "" {
		switch raw {
		case "2xx", "3xx", "4xx", "5xx":
			q.StatusClass = raw
		default:
			return q, &traffic.Refusal{
				Code:    "invalid-request",
				Status:  http.StatusBadRequest,
				Message: fmt.Sprintf("statusClass %q must be one of 2xx, 3xx, 4xx, 5xx", raw),
				Action:  "pass statusClass=2xx|3xx|4xx|5xx or omit it",
			}
		}
	}
	if raw := values.Get("afterSeq"); raw != "" {
		v, err := strconv.ParseUint(raw, 10, 64)
		if err != nil {
			return q, &traffic.Refusal{
				Code:    "invalid-request",
				Status:  http.StatusBadRequest,
				Message: fmt.Sprintf("afterSeq %q must be an unsigned integer", raw),
				Action:  "pass a non-negative integer sequence number",
			}
		}
		q.AfterSeq = v
		q.HasAfterSeq = true
	}
	if raw := values.Get("limit"); raw != "" {
		v, err := strconv.Atoi(raw)
		if err != nil || v < 1 || v > observe.MaxQueryLimit {
			return q, &traffic.Refusal{
				Code:    "invalid-request",
				Status:  http.StatusBadRequest,
				Message: fmt.Sprintf("limit %q must be between 1 and %d", raw, observe.MaxQueryLimit),
				Action:  "pass a bounded limit within range",
			}
		}
		q.Limit = v
	}
	if raw := values.Get("since"); raw != "" {
		parsed, err := time.Parse(time.RFC3339Nano, raw)
		if err != nil {
			return q, &traffic.Refusal{
				Code:    "invalid-request",
				Status:  http.StatusBadRequest,
				Message: fmt.Sprintf("since %q must be an RFC3339 timestamp", raw),
				Action:  "pass an ISO-8601 UTC timestamp such as 2026-12-19T12:00:00Z",
			}
		}
		q.Since = parsed
	}
	return q, nil
}

func parseMetricsWindow(r *http.Request) (int, *traffic.Refusal) {
	raw := r.URL.Query().Get("windowMinutes")
	if raw == "" {
		return 15, nil
	}
	v, err := strconv.Atoi(raw)
	if err != nil || v < 1 || v > 60 {
		return 0, &traffic.Refusal{
			Code:    "invalid-request",
			Status:  http.StatusBadRequest,
			Message: fmt.Sprintf("windowMinutes %q must be between 1 and 60", raw),
			Action:  "pass windowMinutes=1..60 or omit it",
		}
	}
	return v, nil
}

func decode(w http.ResponseWriter, r *http.Request, into any) bool {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBody))
	decoder.DisallowUnknownFields()
	err := decoder.Decode(into)
	if errors.Is(err, io.EOF) {
		err = errors.New("the body is empty; send a JSON object, {} for all defaults")
	}
	if err != nil {
		refuse(w, &traffic.Refusal{
			Code: "invalid-request", Status: http.StatusBadRequest,
			Message: "the request body is not the operation's JSON object: " + err.Error(),
			Action:  "send the body the protocol names for this operation",
		})
		return false
	}
	return true
}

func finish(w http.ResponseWriter, run func() (any, error)) {
	result, err := run()
	if err != nil {
		var refusal *traffic.Refusal
		if errors.As(err, &refusal) {
			refuse(w, refusal)
			return
		}
		refuse(w, &traffic.Refusal{
			Code: "internal", Status: http.StatusInternalServerError,
			Message: err.Error(), Action: "read the switch's journal",
		})
		return
	}
	reply(w, http.StatusOK, result)
}

func refuse(w http.ResponseWriter, r *traffic.Refusal) {
	reply(w, r.Status, wire.Error{Schema: wire.ErrorSchema, Code: r.Code, Message: r.Message, Action: r.Action})
}

func reply(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// Serve answers the control socket until ctx ends, waiting for active requests (including a
// handover whose own handler ended ctx) to finish writing their responses before returning.
func Serve(ctx context.Context, listener net.Listener, handler http.Handler) error {
	server := &http.Server{Handler: handler, ReadHeaderTimeout: 5 * time.Second}
	serveCtx, cancelServe := context.WithCancel(ctx)
	defer cancelServe()
	shutdownDone := make(chan struct{})
	go func() {
		defer close(shutdownDone)
		<-serveCtx.Done()
		if ctx.Err() == nil {
			return
		}
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdown)
	}()
	err := server.Serve(listener)
	cancelServe()
	<-shutdownDone
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}
