package traffic

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"trafficswitch/internal/state"
	"trafficswitch/internal/testkit"
	"trafficswitch/internal/wire"
)

func TestOwnerIsolationRefusesCrossProjectOverwriteAndHostHijack(t *testing.T) {
	testkit.Limit(t, 30*time.Second)
	dir := t.TempDir()
	store := state.Store{Path: filepath.Join(dir, "state.json")}
	router := NewRouter(&Options{
		ConnectTimeout:        time.Second,
		ResponseHeaderTimeout: 10 * time.Second,
		WebSocketCloseGrace:   500 * time.Millisecond,
		Logger:                slog.New(slog.NewTextHandler(io.Discard, nil)),
		Save:                  store.Save,
		SaveOwners:            store.SaveOwners,
	})
	server := httptest.NewServer(router)
	t.Cleanup(server.Close)

	targetA := testkit.NewTarget(t, "A")
	targetB := testkit.NewTarget(t, "B")
	ownerA := &wire.ServiceOwner{ProjectID: "project-a", DeploymentID: "primary", Environment: "production"}
	ownerB := &wire.ServiceOwner{ProjectID: "project-b", DeploymentID: "primary", Environment: "production"}

	deploy(t, router, "project-a-primary-production-api", wire.DeployRequest{
		Target: targetA.Address(),
		Hosts:  []string{"api.a.example"},
		Owner:  ownerA,
	})

	// 1. Project B trying to overwrite Project A's service name is refused with owner-conflict.
	_, err := router.Deploy(context.Background(), "project-a-primary-production-api", wire.DeployRequest{
		Target: targetB.Address(),
		Hosts:  []string{"api.b.example"},
		Health: health(),
		Owner:  ownerB,
	})
	var refusal *Refusal
	if !errors.As(err, &refusal) || refusal.Code != "owner-conflict" {
		t.Fatalf("expected owner-conflict when project-b overwrites project-a service, got %v", err)
	}

	// 2. Project B trying to claim Project A's host under its own service name is refused with route-conflict naming ownerA.
	_, err = router.Deploy(context.Background(), "project-b-primary-production-api", wire.DeployRequest{
		Target: targetB.Address(),
		Hosts:  []string{"api.a.example"},
		Health: health(),
		Owner:  ownerB,
	})
	if !errors.As(err, &refusal) || refusal.Code != "route-conflict" || !strings.Contains(refusal.Message, "project-a/primary/production") {
		t.Fatalf("expected route-conflict naming project-a/primary/production, got %v", err)
	}

	// 3. Unowned legacy client trying to overwrite Project A's service with foreign target & hosts is refused.
	_, err = router.Deploy(context.Background(), "project-a-primary-production-api", wire.DeployRequest{
		Target: targetB.Address(),
		Hosts:  []string{"api.b.example"},
		Health: health(),
	})
	if !errors.As(err, &refusal) || refusal.Code != "owner-conflict" {
		t.Fatalf("expected owner-conflict for unowned foreign overwrite, got %v", err)
	}

	// 4. Project B deploying under its own scoped name and host succeeds beside Project A.
	deploy(t, router, "project-b-primary-production-api", wire.DeployRequest{
		Target: targetB.Address(),
		Hosts:  []string{"api.b.example"},
		Owner:  ownerB,
	})
	if status, _, body := get(t, server.URL+"/", "api.a.example"); status != 200 || body != "A" {
		t.Fatalf("project-a route broken: %d %q", status, body)
	}
	if status, _, body := get(t, server.URL+"/", "api.b.example"); status != 200 || body != "B" {
		t.Fatalf("project-b route broken: %d %q", status, body)
	}

	// 5. Status without includeOwner keeps v1 wire shape; StatusWithOptions(true) includes owners.
	plain := router.Status()
	for _, svc := range plain {
		if svc.Owner != nil {
			t.Fatalf("plain Status() must omit Owner for strict v1 readers, got %+v", svc.Owner)
		}
	}
	withOwner := router.StatusWithOptions(true)
	if len(withOwner) != 2 || withOwner[0].Owner == nil || withOwner[0].Owner.ProjectID != "project-a" ||
		withOwner[1].Owner == nil || withOwner[1].Owner.ProjectID != "project-b" {
		t.Fatalf("StatusWithOptions(true) = %+v", withOwner)
	}

	// 6. State stays traffic-switch-state/v1 and owners persist across restart via state.json.owners.
	file, found, err := store.Load()
	if err != nil || !found || file.Schema != state.Schema {
		t.Fatalf("state load failed: %+v %v %v", file, found, err)
	}
	owners, err := store.LoadOwners()
	if err != nil || len(owners) != 2 {
		t.Fatalf("owners load failed: %+v %v", owners, err)
	}
	restarted := NewRouter(&Options{
		ConnectTimeout:        time.Second,
		ResponseHeaderTimeout: 10 * time.Second,
		WebSocketCloseGrace:   500 * time.Millisecond,
		Logger:                slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err := restarted.RestoreWithOwners(file, owners); err != nil {
		t.Fatalf("restore with owners: %v", err)
	}
	_, err = restarted.Deploy(context.Background(), "project-a-primary-production-api", wire.DeployRequest{
		Target: targetB.Address(),
		Hosts:  []string{"api.b.example"},
		Health: health(),
		Owner:  ownerB,
	})
	if !errors.As(err, &refusal) || refusal.Code != "owner-conflict" {
		t.Fatalf("owner isolation lost after restart: %v", err)
	}
}

func TestAtomicRenameMigratesLegacyServiceUnderLoadWithZeroDrops(t *testing.T) {
	testkit.Limit(t, 30*time.Second)
	dir := t.TempDir()
	store := state.Store{Path: filepath.Join(dir, "state.json")}
	router := NewRouter(&Options{
		ConnectTimeout:        time.Second,
		ResponseHeaderTimeout: 10 * time.Second,
		WebSocketCloseGrace:   500 * time.Millisecond,
		Logger:                slog.New(slog.NewTextHandler(io.Discard, nil)),
		Save:                  store.Save,
		SaveOwners:            store.SaveOwners,
	})
	server := httptest.NewServer(router)
	t.Cleanup(server.Close)

	targetA := testkit.NewTarget(t, "A")
	targetB := testkit.NewTarget(t, "B")
	ownerA := &wire.ServiceOwner{ProjectID: "project-a", DeploymentID: "primary", Environment: "production"}
	ownerB := &wire.ServiceOwner{ProjectID: "project-b", DeploymentID: "primary", Environment: "production"}

	// Seed legacy unprefixed service without owner metadata.
	deploy(t, router, "primary-production-api", wire.DeployRequest{
		Target: targetA.Address(),
		Hosts:  []string{"api.a.example"},
	})

	// Foreign project cannot hijack the legacy service directly.
	_, err := router.Deploy(context.Background(), "primary-production-api", wire.DeployRequest{
		Target: targetB.Address(),
		Hosts:  []string{"api.b.example"},
		Health: health(),
		Owner:  ownerB,
	})
	var refusal *Refusal
	if !errors.As(err, &refusal) || refusal.Code != "owner-conflict" {
		t.Fatalf("expected owner-conflict when foreign project deploys over legacy service, got %v", err)
	}

	// Atomically rename legacy service under active concurrent HTTP traffic with Host header.
	ctx, stopLoad := context.WithCancel(context.Background())
	loadErrs := make(chan error, 8)
	doneLoad := make(chan struct{}, 8)
	for range 8 {
		go func() {
			defer func() { doneLoad <- struct{}{} }()
			for ctx.Err() == nil {
				req, _ := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+"/", nil)
				req.Host = "api.a.example"
				res, reqErr := testClient.Do(req)
				if reqErr != nil {
					if ctx.Err() != nil {
						return
					}
					select {
					case loadErrs <- reqErr:
					default:
					}
					return
				}
				body, _ := io.ReadAll(res.Body)
				res.Body.Close()
				if res.StatusCode != 200 || strings.TrimSpace(string(body)) != "A" {
					select {
					case loadErrs <- errors.New(res.Status + " " + string(body)):
					default:
					}
					return
				}
			}
		}()
	}
	renamed, err := router.Rename("primary-production-api", wire.RenameRequest{
		To:            "project-a-primary-production-api",
		ExpectedOwner: ownerA,
	})
	stopLoad()
	for range 8 {
		<-doneLoad
	}
	if err != nil {
		t.Fatalf("rename failed: %v", err)
	}
	select {
	case reqErr := <-loadErrs:
		t.Fatalf("request failed across atomic rename: %v", reqErr)
	default:
	}
	if renamed.From != "primary-production-api" || renamed.To != "project-a-primary-production-api" || renamed.Owner == nil || renamed.Owner.ProjectID != "project-a" {
		t.Fatalf("unexpected rename result: %+v", renamed)
	}

	// Verify state.json and state.json.owners both hold the migrated name and owner.
	file, found, err := store.Load()
	if err != nil || !found || len(file.Services) != 1 || file.Services[0].Name != "project-a-primary-production-api" {
		t.Fatalf("state after rename: %+v %v %v", file, found, err)
	}
	owners, err := store.LoadOwners()
	if err != nil || owners["project-a-primary-production-api"] != *ownerA {
		t.Fatalf("owners after rename: %+v %v", owners, err)
	}
	raw, _ := json.Marshal(router.StatusWithOptions(false))
	if strings.Contains(string(raw), `"owner"`) {
		t.Fatalf("StatusWithOptions(false) leaked owner field: %s", string(raw))
	}

	// Project B can now deploy its own scoped name alongside Project A without conflict.
	deploy(t, router, "project-b-primary-production-api", wire.DeployRequest{
		Target: targetB.Address(),
		Hosts:  []string{"api.b.example"},
		Owner:  ownerB,
	})
	if status, _, body := get(t, server.URL+"/", "api.a.example"); status != 200 || body != "A" {
		t.Fatalf("project-a after rename: %d %q", status, body)
	}
	if status, _, body := get(t, server.URL+"/", "api.b.example"); status != 200 || body != "B" {
		t.Fatalf("project-b beside renamed project-a: %d %q", status, body)
	}
}

func TestInPlaceRenameBackfillsOwnerWithoutDroppingTrafficAndBlocksForeignDeploy(t *testing.T) {
	testkit.Limit(t, 30*time.Second)
	dir := t.TempDir()
	store := state.Store{Path: filepath.Join(dir, "state.json")}
	router := NewRouter(&Options{
		ConnectTimeout:        time.Second,
		ResponseHeaderTimeout: 10 * time.Second,
		WebSocketCloseGrace:   500 * time.Millisecond,
		Logger:                slog.New(slog.NewTextHandler(io.Discard, nil)),
		Save:                  store.Save,
		SaveOwners:            store.SaveOwners,
	})
	server := httptest.NewServer(router)
	t.Cleanup(server.Close)

	targetA := testkit.NewTarget(t, "A")
	targetB := testkit.NewTarget(t, "B")
	ownerA := &wire.ServiceOwner{ProjectID: "project-a", DeploymentID: "primary", Environment: "production"}
	ownerB := &wire.ServiceOwner{ProjectID: "project-b", DeploymentID: "primary", Environment: "production"}
	svcName := "project-a-primary-production-api"

	// Seed already-scoped service without owner metadata (owner: nil).
	deploy(t, router, svcName, wire.DeployRequest{
		Target: targetA.Address(),
		Hosts:  []string{"api.a.example"},
	})
	before := router.StatusWithOptions(true)
	if len(before) != 1 || before[0].Owner != nil {
		t.Fatalf("expected unowned service before backfill, got %+v", before)
	}
	originalSwitchAt := before[0].LastSwitchAt

	// Backfill owner in place (from == to) under live traffic without detaching the target.
	res, err := router.Rename(svcName, wire.RenameRequest{
		To:            svcName,
		ExpectedOwner: ownerA,
	})
	if err != nil {
		t.Fatalf("in-place owner backfill failed: %v", err)
	}
	if res.From != svcName || res.To != svcName || res.Owner == nil || *res.Owner != *ownerA {
		t.Fatalf("unexpected backfill result: %+v", res)
	}
	after := router.StatusWithOptions(true)
	if len(after) != 1 || after[0].Owner == nil || *after[0].Owner != *ownerA {
		t.Fatalf("expected owner %+v after backfill, got %+v", ownerA, after)
	}
	if originalSwitchAt == nil || after[0].LastSwitchAt == nil || *after[0].LastSwitchAt != *originalSwitchAt {
		t.Fatalf("in-place backfill must keep LastSwitchAt %v, got %v", originalSwitchAt, after[0].LastSwitchAt)
	}
	owners, err := store.LoadOwners()
	if err != nil || owners[svcName] != *ownerA {
		t.Fatalf("owners file after backfill: %+v %v", owners, err)
	}
	if status, _, body := get(t, server.URL+"/", "api.a.example"); status != 200 || body != "A" {
		t.Fatalf("traffic broken after in-place backfill: %d %q", status, body)
	}

	// Foreign deploy or rename is now refused with 409 owner-conflict.
	var refusal *Refusal
	_, err = router.Deploy(context.Background(), svcName, wire.DeployRequest{
		Target: targetB.Address(),
		Hosts:  []string{"api.a.example"},
		Health: health(),
		Owner:  ownerB,
	})
	if !errors.As(err, &refusal) || refusal.Code != "owner-conflict" || refusal.Status != http.StatusConflict {
		t.Fatalf("expected 409 owner-conflict on foreign deploy, got %v", err)
	}
	_, err = router.Rename(svcName, wire.RenameRequest{
		To:            svcName,
		ExpectedOwner: ownerB,
	})
	if !errors.As(err, &refusal) || refusal.Code != "owner-conflict" || refusal.Status != http.StatusConflict {
		t.Fatalf("expected 409 owner-conflict on foreign rename, got %v", err)
	}
}
