package queue

import (
	"context"
	"errors"
	"testing"

	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"
)

// workCutShort runs a job whose work is cut short by its context, with the
// queue stopping or not.
func workCutShort(t *testing.T, stopping bool) error {
	t.Helper()
	failed := false
	w := &worker[PreviewArgs]{
		kind: kind[PreviewArgs]{
			run: func(ctx context.Context, _ PreviewArgs) error { return ctx.Err() },
			fail: func(context.Context, PreviewArgs, string) error {
				failed = true
				return nil
			},
		},
		stopping: func() bool { return stopping },
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	err := w.Work(ctx, &river.Job[PreviewArgs]{JobRow: &rivertype.JobRow{Attempt: 5, MaxAttempts: 5}})
	if failed && stopping {
		t.Error("a job cut short by shutdown was marked failed")
	}
	return err
}

// A job cut short by shutdown is snoozed, so it runs again at the next start
// without counting an attempt, rather than left running for River to rescue
// and count as a death.
func TestWorker_ShutdownSnoozesTheJob(t *testing.T) {
	var snooze *river.JobSnoozeError
	if err := workCutShort(t, true); !errors.As(err, &snooze) {
		t.Fatalf("got %v, want the job snoozed", err)
	}
}

// A job cut short by its own timeout is an error, and River retries it.
func TestWorker_TimeoutIsAnError(t *testing.T) {
	var snooze *river.JobSnoozeError
	err := workCutShort(t, false)
	if err == nil || errors.As(err, &snooze) {
		t.Fatalf("got %v, want the context's error", err)
	}
}
