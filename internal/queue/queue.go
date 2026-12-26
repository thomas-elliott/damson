// Package queue backs damson's background jobs with River (riverqueue.com), a
// Postgres-backed job queue. It replaces the hand-rolled goroutine pools: the
// import and preview pipelines are unchanged and are simply wrapped by River
// workers, while enqueue becomes a river_job row instead of a buffered channel.
//
// River runs on its own dedicated pgxpool (separate from GORM's connection
// pool) so the queue's LISTEN/NOTIFY-driven, low-latency pickup and its
// connection usage stay isolated from web traffic.
package queue

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"runtime"
	"slices"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/riverdriver/riverdatabasesql"
	"github.com/riverqueue/river/riverdriver/riverpgxv5"
	"github.com/riverqueue/river/rivermigrate"
	"github.com/riverqueue/river/rivertype"
	"gorm.io/gorm"

	"github.com/thomas-elliott/damson/internal/db"
	"github.com/thomas-elliott/damson/internal/enrich"
	"github.com/thomas-elliott/damson/internal/ingest"
	"github.com/thomas-elliott/damson/internal/preview"
)

// Queue names. Imports and previews run on separate queues so each can be sized
// independently and, later, moved to a dedicated worker container.
const (
	QueueImport      = "import"
	QueuePreview     = "preview"
	QueueStoreLookup = "store_lookup"
)

// storeLookupTimeout bounds one store lookup. A lookup may sit out up to three
// store pauses of at most 10 minutes each, then store a gallery.
const storeLookupTimeout = 45 * time.Minute

// DefaultJobTimeout is the per-job ceiling when a queue timeout is unset.
const DefaultJobTimeout = 30 * time.Minute

// DefaultImportTimeout is the ceiling on one import when Config leaves it
// unset. Generous because imports can be multi-GB.
const DefaultImportTimeout = 3 * time.Hour

// rescueMargin is how long past a job's own timeout River waits before it
// treats a job still marked running as one whose process died, and retries
// it. River cannot tell a dead job from a live one, so the margin gives a job
// whose timeout has fired time to return.
const rescueMargin = 5 * time.Minute

// defaultSoftStopTimeout is how long Stop lets running jobs finish before it
// cancels them, when Config.SoftStopTimeout is unset.
const defaultSoftStopTimeout = 5 * time.Second

// killedLimit is how many attempts at a job may die with the process before
// its row is marked failed rather than retried. A job that keeps killing the
// server, such as one that runs it out of memory, would otherwise do so on
// every retry, and again at every boot.
const killedLimit = 2

// rescuedError is the error River's rescuer records for an attempt that was
// still running when its process died. TestQueue_ImportKilledTwiceIsFailed
// checks it against River.
const rescuedError = "Stuck job rescued by JobRescuer"

// killedAttempts counts the attempts at job that died with their process.
func killedAttempts(job *rivertype.JobRow) int {
	n := 0
	for _, e := range job.Errors {
		if e.Error == rescuedError {
			n++
		}
	}
	return n
}

// ImportArgs is the River payload for an import job. It carries only ids; the
// pipeline loads everything else from the DB.
type ImportArgs struct {
	ImportID  uint `json:"import_id"`
	LibraryID uint `json:"library_id"`
}

// Kind identifies the job type in the river_job table.
func (ImportArgs) Kind() string { return "import" }

// PreviewArgs is the River payload for a preview job. FileID == 0 means every
// queued file in the version.
type PreviewArgs struct {
	LibraryID uint `json:"library_id"`
	VersionID uint `json:"version_id"`
	FileID    uint `json:"file_id"`
}

// Kind identifies the job type in the river_job table.
func (PreviewArgs) Kind() string { return "preview" }

// StoreLookupArgs is the River payload for one background store lookup. The
// store_lookups row carries everything else.
type StoreLookupArgs struct {
	LookupID uint `json:"lookup_id"`
}

// Kind identifies the job type in the river_job table.
func (StoreLookupArgs) Kind() string { return "store_lookup" }

// StoreLookupRunner runs queued store lookups. *enrich.Lookups is the
// production one.
type StoreLookupRunner interface {
	Run(ctx context.Context, lookupID uint) error
	// Fail records a lookup failed once River has given up on it.
	Fail(ctx context.Context, lookupID uint, reason string) error
	// Resume re-enqueues every lookup left queued.
	Resume(ctx context.Context, enq enrich.LookupEnqueuer) (int, error)
}

// kind is one job kind: the queue it runs on, how it runs, what marks its row
// failed once River gives up, and the boot sweep that re-enqueues the rows
// left unfinished. Every kind has all of them, so no row is left in flight.
type kind[A river.JobArgs] struct {
	queue   string
	workers int
	timeout time.Duration
	run     func(context.Context, A) error
	// terminal reports that run already marked the row failed, so River
	// cancels the job instead of retrying it. Optional.
	terminal func(context.Context, A) bool
	// failKilled marks the row failed once killedLimit attempts have died
	// with the process. Kinds that track their own interrupted work, as
	// previews do per file, leave it off.
	failKilled bool
	fail       func(context.Context, A, string) error
	resume     func(context.Context) (int, error)
}

// worker runs one kind's jobs for River.
type worker[A river.JobArgs] struct {
	river.WorkerDefaults[A]
	kind kind[A]
	// stopping reports that the queue is shutting down.
	stopping func() bool
}

func (w *worker[A]) Work(ctx context.Context, job *river.Job[A]) error {
	if n := killedAttempts(job.JobRow); w.kind.failKilled && n >= killedLimit {
		reason := fmt.Sprintf("the server stopped %d times while running this, so it was not tried again", n)
		if err := w.kind.fail(context.WithoutCancel(ctx), job.Args, reason); err != nil {
			return fmt.Errorf("mark killed job failed: %w", err)
		}
		return river.JobCancel(errors.New(reason))
	}
	if w.kind.timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, w.kind.timeout)
		defer cancel()
	}
	err := w.kind.run(ctx, job.Args)
	if err == nil {
		return nil
	}
	if ctx.Err() != nil && w.stopping() {
		// Shutdown cut the job short. Snoozed, it runs again at the next
		// start without counting an attempt, and River does not rescue it,
		// so a deploy is not counted as a death.
		return river.JobSnooze(0)
	}
	// The job's own context may have timed out, so the checks below run
	// without it.
	ctx = context.WithoutCancel(ctx)
	if w.kind.terminal != nil && w.kind.terminal(ctx, job.Args) {
		return river.JobCancel(err)
	}
	// On the last attempt, mark the row failed so it doesn't stay in flight
	// until the next start.
	if job.Attempt >= job.MaxAttempts {
		if merr := w.kind.fail(ctx, job.Args, err.Error()); merr != nil {
			slog.Warn("queue: mark job failed on last attempt", "kind", job.Kind, "job_id", job.ID, "err", merr)
		}
	}
	return err
}

func (w *worker[A]) Timeout(*river.Job[A]) time.Duration { return w.kind.timeout + rescueMargin }

// sweep is one kind's boot-time resume.
type sweep struct {
	queue  string
	resume func(context.Context) (int, error)
}

// register adds a kind's worker, queue and sweep.
func register[A river.JobArgs](q *Queue, workers *river.Workers, queues map[string]river.QueueConfig, k kind[A]) {
	river.AddWorker(workers, &worker[A]{kind: k, stopping: q.stopping.Load})
	queues[k.queue] = river.QueueConfig{MaxWorkers: k.workers}
	q.sweeps = append(q.sweeps, sweep{queue: k.queue, resume: k.resume})
}

func importKind(q *Queue, deps ingest.Deps, workers int, timeout time.Duration) kind[ImportArgs] {
	return kind[ImportArgs]{
		queue: QueueImport, workers: workers, timeout: timeout, failKilled: true,
		run: func(ctx context.Context, a ImportArgs) error {
			return ingest.Run(ctx, deps, ingest.Job{ImportID: a.ImportID, LibraryID: a.LibraryID})
		},
		// The pipeline marks the row failed for terminal input errors
		// (missing source blob, library mismatch), which no retry fixes.
		terminal: func(ctx context.Context, a ImportArgs) bool { return ingest.IsFailed(ctx, deps.DB, a.ImportID) },
		fail: func(ctx context.Context, a ImportArgs, reason string) error {
			return ingest.FailImport(ctx, deps, a.ImportID, reason)
		},
		resume: func(ctx context.Context) (int, error) { return ingest.ResumeInFlight(ctx, deps.DB, q.Imports()) },
	}
}

func previewKind(q *Queue, deps preview.Deps, workers int, timeout time.Duration) kind[PreviewArgs] {
	return kind[PreviewArgs]{
		queue: QueuePreview, workers: workers, timeout: timeout,
		run: func(ctx context.Context, a PreviewArgs) error {
			return preview.ProcessVersion(ctx, deps, a.LibraryID, a.VersionID, a.FileID)
		},
		// The job's error is not for users, and previews only fail here on
		// the last attempt, so the reason says that instead.
		fail: func(ctx context.Context, a PreviewArgs, _ string) error {
			reason := fmt.Sprintf("the preview job failed %d times", maxAttempts)
			return preview.FailJob(ctx, deps.DB, preview.Job{LibraryID: a.LibraryID, VersionID: a.VersionID, FileID: a.FileID}, reason)
		},
		// Files an earlier build could not render are queued first, so the
		// resume enqueues them with the rest.
		resume: func(ctx context.Context) (int, error) {
			if _, err := preview.QueueNewlySupported(ctx, deps.DB); err != nil {
				return 0, err
			}
			return preview.ResumeInFlight(ctx, deps.DB, q.Previews())
		},
	}
}

func storeLookupKind(q *Queue, r StoreLookupRunner) kind[StoreLookupArgs] {
	return kind[StoreLookupArgs]{
		// One lookup at a time, so the store sees one caller however many
		// lookups are queued.
		queue: QueueStoreLookup, workers: 1, timeout: storeLookupTimeout, failKilled: true,
		run: func(ctx context.Context, a StoreLookupArgs) error { return r.Run(ctx, a.LookupID) },
		fail: func(ctx context.Context, a StoreLookupArgs, reason string) error {
			return r.Fail(ctx, a.LookupID, reason)
		},
		resume: func(ctx context.Context) (int, error) { return r.Resume(ctx, q.StoreLookups()) },
	}
}

// Config configures the queue. ImportDeps.Previews is overwritten with the
// River-backed preview enqueuer so the import→preview handoff also flows through
// River.
type Config struct {
	DSN string
	// DB is the GORM database whose transactions jobs are inserted in.
	DB *gorm.DB

	ImportWorkers  int
	PreviewWorkers int

	ImportJobTimeout  time.Duration
	PreviewJobTimeout time.Duration

	// SoftStopTimeout is how long Stop lets running jobs finish before it
	// cancels them. Keep it below the time Stop is given, so a cancelled job
	// has time to record that it was cut short. Zero means 5 seconds.
	SoftStopTimeout time.Duration

	ImportDeps  ingest.Deps
	PreviewDeps preview.Deps
	// StoreLookups runs store lookups. Without it the queue has no
	// store_lookup kind.
	StoreLookups StoreLookupRunner

	Logger *slog.Logger

	// Schema targets a specific Postgres schema for River's tables. Empty means
	// use the connection's search_path (production). Tests set it to isolate
	// per-test schemas.
	Schema string
}

// Queue owns the River clients. The worker client runs on its own pgx pool;
// the insert-only client runs on GORM's connections, so a job is inserted in
// the transaction that creates its row.
type Queue struct {
	// stopping is set once Stop is called.
	stopping atomic.Bool
	pool     *pgxpool.Pool
	client   *river.Client[pgx.Tx]
	inserter *river.Client[*sql.Tx]
	sweeps   []sweep
}

// New builds the dedicated pgxpool, applies River's schema migrations, and
// constructs the River client with the import and preview queues wired to their
// workers. The client is not started; call Start.
func New(ctx context.Context, cfg Config) (*Queue, error) {
	pool, err := pgxpool.New(ctx, cfg.DSN)
	if err != nil {
		return nil, fmt.Errorf("queue: open pgx pool: %w", err)
	}

	driver := riverpgxv5.New(pool)

	migrator, err := rivermigrate.New(driver, &rivermigrate.Config{Schema: cfg.Schema})
	if err != nil {
		pool.Close()
		return nil, fmt.Errorf("queue: new migrator: %w", err)
	}
	if err := migrateLocked(ctx, pool, migrator); err != nil {
		pool.Close()
		return nil, fmt.Errorf("queue: migrate: %w", err)
	}

	q := &Queue{pool: pool}

	importTimeout := cfg.ImportJobTimeout
	if importTimeout <= 0 {
		importTimeout = DefaultImportTimeout
	}
	previewTimeout := cfg.PreviewJobTimeout
	if previewTimeout <= 0 {
		previewTimeout = DefaultJobTimeout
	}

	importWorkers := cfg.ImportWorkers
	if importWorkers <= 0 {
		importWorkers = runtime.GOMAXPROCS(0)
	}
	previewWorkers := cfg.PreviewWorkers
	if previewWorkers <= 0 {
		previewWorkers = runtime.GOMAXPROCS(0)
	}

	importDeps := cfg.ImportDeps
	importDeps.Previews = PreviewEnqueuer{q: q}

	workers := river.NewWorkers()
	queues := map[string]river.QueueConfig{}
	register(q, workers, queues, importKind(q, importDeps, importWorkers, importTimeout))
	register(q, workers, queues, previewKind(q, cfg.PreviewDeps, previewWorkers, previewTimeout))
	if cfg.StoreLookups != nil {
		register(q, workers, queues, storeLookupKind(q, cfg.StoreLookups))
	}

	softStop := cfg.SoftStopTimeout
	if softStop <= 0 {
		softStop = defaultSoftStopTimeout
	}
	client, err := river.NewClient(driver, &river.Config{
		Logger:               cfg.Logger,
		JobTimeout:           DefaultJobTimeout,
		RescueStuckJobsAfter: rescueAfter(importTimeout, previewTimeout, storeLookupTimeout),
		SoftStopTimeout:      softStop,
		Schema:               cfg.Schema,
		Queues:               queues,
		Workers:              workers,
	})
	if err != nil {
		pool.Close()
		return nil, fmt.Errorf("queue: new client: %w", err)
	}
	sqlDB, err := cfg.DB.DB()
	if err != nil {
		pool.Close()
		return nil, fmt.Errorf("queue: gorm sql.DB: %w", err)
	}
	inserter, err := river.NewClient(riverdatabasesql.New(sqlDB), &river.Config{
		Logger: cfg.Logger,
		Schema: cfg.Schema,
	})
	if err != nil {
		pool.Close()
		return nil, fmt.Errorf("queue: new insert client: %w", err)
	}
	q.inserter = inserter
	q.client = client
	return q, nil
}

func rescueAfter(timeouts ...time.Duration) time.Duration {
	return slices.Min(timeouts) + rescueMargin
}

// migrateLocked runs River's up-migration while holding the same Postgres
// advisory lock db.Migrate uses, so concurrent server startups serialise their
// schema changes (rivermigrate does not lock on its own).
func migrateLocked(ctx context.Context, pool *pgxpool.Pool, migrator *rivermigrate.Migrator[pgx.Tx]) error {
	conn, err := pool.Acquire(ctx)
	if err != nil {
		return fmt.Errorf("acquire conn for lock: %w", err)
	}
	defer conn.Release()

	if _, err := conn.Exec(ctx, `SELECT pg_advisory_lock($1)`, db.AdvisoryLockKey); err != nil {
		return fmt.Errorf("advisory lock: %w", err)
	}
	defer func() { _, _ = conn.Exec(ctx, `SELECT pg_advisory_unlock($1)`, db.AdvisoryLockKey) }()

	_, err = migrator.Migrate(ctx, rivermigrate.DirectionUp, nil)
	return err
}

// Resume runs every kind's boot sweep, re-enqueueing the rows left
// unfinished by a crash or deploy, and logs what each found. River dedupes by
// args, so it is safe on every boot.
func (q *Queue) Resume(ctx context.Context) {
	for _, s := range q.sweeps {
		if n, err := s.resume(ctx); err != nil {
			slog.Warn("queue: resume failed", "queue", s.queue, "err", err)
		} else if n > 0 {
			slog.Info("queue: resumed", "queue", s.queue, "enqueued", n)
		}
	}
}

// insert adds a job in db's transaction, so it commits or rolls back with the
// row it is for. Outside a transaction it is inserted on its own.
func (q *Queue) insert(db *gorm.DB, args river.JobArgs, queue string) error {
	opts := &river.InsertOpts{
		Queue:       queue,
		MaxAttempts: maxAttempts,
		UniqueOpts:  river.UniqueOpts{ByArgs: true, ByState: activeStates},
	}
	ctx := db.Statement.Context
	if ctx == nil {
		ctx = context.Background()
	}
	var err error
	if tx, ok := db.Statement.ConnPool.(*sql.Tx); ok {
		_, err = q.inserter.InsertTx(ctx, tx, args, opts)
	} else {
		_, err = q.inserter.Insert(ctx, args, opts)
	}
	if err != nil {
		return fmt.Errorf("queue: insert %s job: %w", args.Kind(), err)
	}
	return nil
}

// Start begins fetching and working jobs.
func (q *Queue) Start(ctx context.Context) error { return q.client.Start(ctx) }

// Stop drains in-flight work, or returns when ctx expires. Jobs still
// running after the soft stop timeout are cancelled and snoozed, to run again
// at the next start. It also closes the dedicated pool.
func (q *Queue) Stop(ctx context.Context) error {
	q.stopping.Store(true)
	err := q.client.Stop(ctx)
	q.pool.Close()
	return err
}

// Imports returns the River-backed import enqueuer.
func (q *Queue) Imports() ImportEnqueuer { return ImportEnqueuer{q: q} }

// Previews returns the River-backed preview enqueuer.
func (q *Queue) Previews() PreviewEnqueuer { return PreviewEnqueuer{q: q} }

// StoreLookups returns the River-backed store lookup enqueuer.
func (q *Queue) StoreLookups() StoreLookupEnqueuer { return StoreLookupEnqueuer{q: q} }
