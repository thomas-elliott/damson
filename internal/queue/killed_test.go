package queue

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/riverqueue/river/rivertype"

	"github.com/thomas-elliott/damson/internal/ingest"
	"github.com/thomas-elliott/damson/internal/models"
)

// An import whose job keeps dying with the server, as one that runs it out of
// memory does, is marked failed after its second death. Before, it was
// retried, and enqueued again at every boot, so it killed the server forever.
func TestQueue_ImportKilledTwiceIsFailed(t *testing.T) {
	q, gdb, _, _ := newUnstartedQueueEnv(t)
	// If the pipeline ran, the import would not fail with the reason
	// asserted below.
	importID, libID := seedImportRow(t, gdb, true)
	enqueue(t, q.Imports().Enqueue(gdb, ingest.Job{ImportID: importID, LibraryID: libID}))

	// The job's first attempt died and River rescued it. Its second attempt
	// was running four hours ago, when the server died again.
	first, err := json.Marshal(rivertype.AttemptError{At: time.Now().Add(-5 * time.Hour), Attempt: 1, Error: rescuedError})
	if err != nil {
		t.Fatal(err)
	}
	if err := gdb.Exec(`UPDATE river_job
		SET state = 'running', attempt = 2, attempted_at = now() - interval '4 hours',
		    errors = ARRAY[?::jsonb]
		WHERE kind = 'import'`, string(first)).Error; err != nil {
		t.Fatalf("arrange the stuck job: %v", err)
	}

	// River's own rescuer records the second death when the queue starts.
	startQueue(t, q)
	waitForRiverState(t, gdb, "import", "retryable")
	if err := gdb.Exec(`UPDATE river_job SET scheduled_at = now() WHERE kind = 'import'`).Error; err != nil {
		t.Fatalf("bring the retry forward: %v", err)
	}

	waitForImportStage(t, gdb, importID, ingest.StageFailed)
	var imp models.AssetImport
	if err := gdb.First(&imp, importID).Error; err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(imp.Error, "stopped 2 times") {
		t.Fatalf("import failed with %q, want the reason that the server stopped twice", imp.Error)
	}
	waitForRiverState(t, gdb, "import", "cancelled")
}
