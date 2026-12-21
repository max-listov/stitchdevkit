package traffic

import (
	"fmt"
	"net/http"

	"trafficswitch/internal/wire"
)

// Refusal is an operation the switch declined: a machine code, the HTTP status the control
// socket answers with, what happened, and what the caller should do about it.
type Refusal struct {
	Code    string
	Status  int
	Message string
	Action  string
}

func (r *Refusal) Error() string { return r.Code + ": " + r.Message }

func invalid(format string, args ...any) *Refusal {
	return &Refusal{
		Code:    "invalid-request",
		Status:  http.StatusBadRequest,
		Message: fmt.Sprintf(format, args...),
		Action:  "correct the request body and send it again",
	}
}

func notFound(name string) *Refusal {
	return &Refusal{
		Code:    "service-not-found",
		Status:  http.StatusNotFound,
		Message: fmt.Sprintf("no service named %q is routed", name),
		Action:  "deploy the service first, or check its name in the status snapshot",
	}
}

func busy(name string) *Refusal {
	return &Refusal{
		Code:    "deploy-in-progress",
		Status:  http.StatusConflict,
		Message: fmt.Sprintf("service %q already has a deploy in progress", name),
		Action:  "wait for the running deploy to return, then send this one again",
	}
}

func cancelled(name string) *Refusal {
	return &Refusal{
		Code:    "deploy-cancelled",
		Status:  http.StatusConflict,
		Message: fmt.Sprintf("the deploy of %q was cancelled before it switched: the service was removed or the caller left", name),
		Action:  "traffic did not move; deploy again if the service should exist",
	}
}

func unhealthy(name, target string, budgetMs int64, last string) *Refusal {
	return &Refusal{
		Code:   "candidate-unhealthy",
		Status: http.StatusUnprocessableEntity,
		Message: fmt.Sprintf("target %s of %q did not answer healthy within %d ms (last: %s); traffic stays where it was",
			target, name, budgetMs, last),
		Action: "make the candidate answer 2xx on its health path, or raise the health budget",
	}
}

func conflict(name, other, prefix string, otherOwner *wire.ServiceOwner) *Refusal {
	ownerNote := ""
	if otherOwner != nil {
		ownerNote = fmt.Sprintf(" (owned by %s)", ownerLabel(otherOwner))
	}
	return &Refusal{
		Code:    "route-conflict",
		Status:  http.StatusConflict,
		Message: fmt.Sprintf("service %q would share host and path prefix %q with service %q%s", name, prefix, other, ownerNote),
		Action:  "give the service its own host or path prefix, or remove the other service first",
	}
}

func ownerConflict(format string, args ...any) *Refusal {
	return &Refusal{
		Code:    "owner-conflict",
		Status:  http.StatusConflict,
		Message: fmt.Sprintf(format, args...),
		Action:  "use a project-scoped service name owned by this deployment, or migrate the existing service explicitly",
	}
}

func stateNotPersisted(err error) *Refusal {
	return &Refusal{
		Code:    "state-not-persisted",
		Status:  http.StatusInternalServerError,
		Message: "the state file could not be written, so nothing was changed: " + err.Error(),
		Action:  "make the state directory writable, then send the operation again; traffic stays where it was",
	}
}

func stateUnreadable(file string) *Refusal {
	return &Refusal{
		Code:    "switch-state-unreadable",
		Status:  http.StatusConflict,
		Message: fmt.Sprintf("the switch started without routes because its state file %s could not be trusted", file),
		Action:  "send the whole desired state with PUT /v1/state; the status snapshot names the preserved file",
	}
}

func handingOver() *Refusal {
	return &Refusal{
		Code:    "switch-handing-over",
		Status:  http.StatusConflict,
		Message: "the switch is handing its sockets to its successor and takes no change meanwhile",
		Action:  "send the operation again once the reload returned; the successor answers it",
	}
}

func handoverBusy(reason string) *Refusal {
	return &Refusal{
		Code:    "handover-busy",
		Status:  http.StatusConflict,
		Message: "the switch cannot hand over now: " + reason,
		Action:  "wait for the deploy to return or resume the paused service, then reload again",
	}
}

// HandoverFailed is the refusal of a handover whose successor did not come up; the answering
// process keeps serving as before.
func HandoverFailed(reason string) *Refusal {
	return &Refusal{
		Code:    "handover-failed",
		Status:  http.StatusInternalServerError,
		Message: "the successor did not take over, and this process keeps serving: " + reason,
		Action:  "read the successor's lines in the journal; restore the previous binary before the next start",
	}
}

func notPaused(name string) *Refusal {
	return &Refusal{
		Code:    "service-not-paused",
		Status:  http.StatusConflict,
		Message: fmt.Sprintf("service %q is not paused", name),
		Action:  "nothing to resume; read the status snapshot",
	}
}
