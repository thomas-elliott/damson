package api

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"gorm.io/gorm"

	"github.com/thomas-elliott/damson/internal/ingest"
	"github.com/thomas-elliott/damson/internal/models"
	"github.com/thomas-elliott/damson/internal/storage"
	"github.com/thomas-elliott/damson/internal/storage/cleanup"
	"github.com/thomas-elliott/damson/internal/uploads"
)

type testPackSession struct {
	ID      uint   `json:"id"`
	FileIDs []uint `json:"file_ids"`
}

func openTestPack(t *testing.T, r http.Handler, manifest packInput) testPackSession {
	t.Helper()
	w := performRequest(r, http.MethodPost, "/api/pack-sessions", manifest)
	requireStatus(t, w, http.StatusCreated)
	return jsonResponse[testPackSession](t, w)
}

func (p testPackSession) route() string { return "/api/pack-sessions/" + itoa(p.ID) }

func (p testPackSession) file(index int) string {
	return p.route() + "/files/" + itoa(p.FileIDs[index])
}

func commitTestPack(t *testing.T, r http.Handler, s testPackSession) packResult {
	t.Helper()
	w := performRequest(r, http.MethodPost, s.route()+"/finalise", nil)
	requireStatus(t, w, http.StatusOK)
	return jsonResponse[packResult](t, w)
}

func TestCustomPack_CommitsFilesAndTagsOnceAndDownloadsSavedVersions(t *testing.T) {
	h, db, _ := newChunkedHandler(t)
	owner := seedUser(t, db, "pack-creator@example.com")
	seedLibraryAndSwitch(t, h, owner)
	r := setupRouter(h, owner)

	session := openTestPack(t, r, packInput{
		Name: "Oak & Pine v2", Tags: []string{"Environment/Forest"},
		Files: []packInputFile{{Path: "Oak/albedo.png", Size: 3}, {Path: "Pine/albedo.png", Size: 4}, {Path: "empty.txt"}},
	})
	requireStatus(t, putChunk(r, session.file(0), []byte("oak")), http.StatusNoContent)
	requireStatus(t, performRequest(r, http.MethodPost, session.route()+"/finalise", nil), http.StatusBadRequest)
	var before int64
	if err := db.Model(&models.Asset{}).Count(&before).Error; err != nil || before != 0 {
		t.Fatalf("asset visible before finalisation: count=%d err=%v", before, err)
	}
	requireStatus(t, putChunk(r, session.file(1), []byte("pine")), http.StatusNoContent)
	requireStatus(t, putChunk(r, session.file(2), nil), http.StatusNoContent)

	var requests sync.WaitGroup
	var replies [2]*httptest.ResponseRecorder
	for i := range replies {
		requests.Go(func() { replies[i] = performRequest(r, http.MethodPost, session.route()+"/finalise", nil) })
	}
	requests.Wait()
	for _, w := range replies {
		requireStatus(t, w, http.StatusOK)
	}
	first := jsonResponse[packResult](t, replies[0])
	if got := jsonResponse[packResult](t, replies[1]); got != first || first.AssetID == 0 || first.VersionID == 0 {
		t.Fatalf("concurrent finalisation created different versions: %+v %+v", first, got)
	}
	assetRoute := "/api/assets/" + itoa(first.AssetID)
	detail := jsonResponse[assetDetailView](t, performGET(r, assetRoute))
	if detail.Name != "Oak & Pine v2" || len(detail.Tags) != 1 || detail.Tags[0].Path != "environment/forest" || len(detail.Files) != 3 {
		t.Fatalf("unexpected pack details: %+v", detail)
	}
	var imp models.AssetImport
	if err := db.Where("asset_id = ?", first.AssetID).First(&imp).Error; err != nil || imp.Stage != ingest.StageDone {
		t.Fatalf("pack processing stage %q, err=%v", imp.Stage, err)
	}
	draft := packInput{AssetID: &first.AssetID, BaseVersionID: &first.VersionID, RemoveIDs: []uint{detail.Files[0].ID},
		Files: []packInputFile{{Path: "Pine/roughness.png", Size: 5}}}
	edit := openTestPack(t, r, draft)
	stale := openTestPack(t, r, draft)
	requireStatus(t, putChunk(r, edit.file(0), []byte("rough")), http.StatusNoContent)
	revised := commitTestPack(t, r, edit)
	if revised.AssetID != first.AssetID || revised.VersionID == first.VersionID {
		t.Fatalf("unexpected revision: %+v", revised)
	}
	requireStatus(t, putChunk(r, stale.file(0), []byte("rough")), http.StatusNoContent)
	w := performRequest(r, http.MethodPost, stale.route()+"/finalise", nil)
	requireStatus(t, w, http.StatusConflict)
	if !strings.Contains(w.Body.String(), "current version changed") {
		t.Fatal(w.Body.String())
	}

	detail = jsonResponse[assetDetailView](t, performGET(r, assetRoute))
	if detail.CurrentVersionID == nil || *detail.CurrentVersionID != revised.VersionID || len(detail.Versions) != 2 {
		t.Fatalf("new revision is not current: %+v", detail.Versions)
	}
	earlier := assetRoute + "/versions/" + itoa(first.VersionID)
	current := assetRoute + "/versions/" + itoa(revised.VersionID)
	wantOld := map[string]string{"Oak/albedo.png": "oak", "Pine/albedo.png": "pine", "empty.txt": ""}
	wantCurrent := map[string]string{"Pine/albedo.png": "pine", "Pine/roughness.png": "rough", "empty.txt": ""}
	verifyPackZip(t, r, earlier, wantOld)
	verifyPackZip(t, r, current, wantCurrent)
	oldFiles := jsonResponse[[]assetFileView](t, performGET(r, earlier+"/files"))
	if len(oldFiles) != len(wantOld) {
		t.Fatalf("earlier version: %+v", oldFiles)
	}
	archivedBlob := performGET(r, "/api/files/"+oldFiles[0].ObjectKey)
	if archivedBlob.Code != http.StatusOK || archivedBlob.Body.String() != "oak" {
		t.Fatalf("earlier blob: %+v", archivedBlob)
	}

	onlyRemove := openTestPack(t, r, packInput{
		AssetID: &revised.AssetID, BaseVersionID: &revised.VersionID, RemoveIDs: []uint{detail.Files[0].ID},
	})
	if len(onlyRemove.FileIDs) != 0 {
		t.Fatalf("removal has a file transfer: %+v", onlyRemove)
	}
	removed := commitTestPack(t, r, onlyRemove)
	delete(wantCurrent, detail.Files[0].RelativePath)
	verifyPackZip(t, r, assetRoute+"/versions/"+itoa(removed.VersionID), wantCurrent)

	outsider := seedUser(t, db, "not-in-pack-library@example.com")
	seedLibraryAndSwitch(t, h, outsider)
	other := setupRouter(h, outsider)
	requireStatus(t, performRequest(other, http.MethodPost, earlier+"/pack-download", nil), http.StatusNotFound)
	requireStatus(t, performGET(other, earlier+"/files"), http.StatusNotFound)
}

func verifyPackZip(t *testing.T, r http.Handler, versionURL string, want map[string]string) {
	t.Helper()
	w := performRequest(r, http.MethodPost, versionURL+"/pack-download", nil)
	requireStatus(t, w, http.StatusOK)
	url := jsonResponse[struct {
		URL string `json:"url"`
	}](t, w).URL
	requireStatus(t, performGET(r, url), http.StatusNotFound)
	req := httptest.NewRequest(http.MethodGet, url, nil)
	for _, cookie := range w.Result().Cookies() {
		req.AddCookie(cookie)
	}
	out := httptest.NewRecorder()
	r.ServeHTTP(out, req)
	requireStatus(t, out, http.StatusOK)
	if got := out.Header().Get("Content-Disposition"); !strings.Contains(got, "attachment") {
		t.Fatalf("Content-Disposition %q", got)
	}
	zr, err := zip.NewReader(bytes.NewReader(out.Body.Bytes()), int64(out.Body.Len()))
	if err != nil {
		t.Fatal(err)
	}
	got := make(map[string]string, len(zr.File))
	for _, f := range zr.File {
		read, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		b, err := io.ReadAll(read)
		_ = read.Close()
		if err != nil {
			t.Fatal(err)
		}
		got[f.Name] = string(b)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("ZIP files: got %v, want %v", got, want)
	}
	out = httptest.NewRecorder()
	r.ServeHTTP(out, req)
	requireStatus(t, out, http.StatusNotFound)
}

func TestCustomPack_RejectsInvalidManifestAndActualSizes(t *testing.T) {
	h, db, _ := newChunkedHandler(t)
	u := seedUser(t, db, "pack-validation@example.com")
	seedLibraryAndSwitch(t, h, u)
	r := setupRouter(h, u)
	for _, files := range [][]packInputFile{
		nil,
		{{Path: "../a"}},
		{{Path: "C:/file"}},
		{{Path: "a"}, {Path: "a"}},
		{{Path: "a"}, {Path: "a/b"}},
		{{Path: "pack.ZIP"}},
		{{Path: "f", Size: -1}},
	} {
		requireStatus(t, performRequest(r, http.MethodPost, "/api/pack-sessions", packInput{Name: "Rejected", Files: files}), http.StatusBadRequest)
	}

	if err := checkPackPaths(make([]models.AssetFile, maxPackFiles), []models.PackFile{{RelativePath: "added"}}); err == nil {
		t.Fatal("the resulting version exceeds the file-count limit")
	}
	requireStatus(t, performRequest(r, http.MethodPost, "/api/pack-sessions", packInput{
		Name: "Large manifest", Files: make([]packInputFile, maxPackFiles),
	}), http.StatusRequestEntityTooLarge)

	session := openTestPack(t, r, packInput{Name: "Exact", Files: []packInputFile{{Path: "file", Size: 4}}})
	requireStatus(t, putChunk(r, session.file(0), []byte("short?")), http.StatusBadRequest)
	requireStatus(t, putChunk(r, session.file(0), []byte("no")), http.StatusBadRequest)
	req := httptest.NewRequest(http.MethodPut, session.file(0), strings.NewReader("overflow"))
	req.ContentLength = -1
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	requireStatus(t, w, http.StatusBadRequest)
	requireStatus(t, putChunk(r, session.file(0), []byte("good")), http.StatusNoContent)
	initial := commitTestPack(t, r, session)
	detail := jsonResponse[assetDetailView](t, performGET(r, "/api/assets/"+itoa(initial.AssetID)))
	requireStatus(t, performRequest(r, http.MethodPost, "/api/pack-sessions", packInput{
		AssetID: &initial.AssetID, BaseVersionID: &initial.VersionID, RemoveIDs: []uint{detail.Files[0].ID},
	}), http.StatusBadRequest)
	srv, err := loadOrCreateServerSettings(db)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(srv).Update("max_upload_bytes", 5).Error; err != nil {
		t.Fatal(err)
	}
	requireStatus(t, performRequest(r, http.MethodPost, "/api/pack-sessions", packInput{
		Name: "Too big", Files: []packInputFile{{Path: "a", Size: 4}, {Path: "b", Size: 2}},
	}), http.StatusRequestEntityTooLarge)
}

func TestCustomPack_ResumesChunksAndReleasesStagedBlobs(t *testing.T) {
	h, db, store := newChunkedHandler(t)
	u := seedUser(t, db, "pack-retry@example.com")
	seedLibraryAndSwitch(t, h, u)
	r := setupRouter(h, u)
	payload := []byte("two chunks worth")
	meta := map[string]string{"sha256": hexSum(payload)}

	open := func(tag string) testPackSession {
		return openTestPack(t, r, packInput{Name: tag, Files: []packInputFile{
			{Path: "small.txt", Size: int64(len(tag))}, {Path: "large.bin", Size: int64(len(payload))},
		}})
	}
	multipart := func(s testPackSession) uploadSessionResponse {
		t.Helper()
		w := performRequest(r, http.MethodPost, s.file(1)+"/multipart", meta)
		requireStatus(t, w, http.StatusOK)
		return jsonResponse[uploadSessionResponse](t, w)
	}
	retained := open("saved")
	requireStatus(t, putChunk(r, retained.file(0), []byte("saved")), http.StatusNoContent)
	up := multipart(retained)
	requireStatus(t, putChunk(r, chunkPath(up.UploadID, 0), payload[:testChunkBytes]), http.StatusOK)
	bad := putChunk(r, chunkPath(up.UploadID, 1), []byte("bad"))
	requireStatus(t, bad, http.StatusBadRequest)
	reopened := multipart(retained)
	if reopened.UploadID != up.UploadID || reopened.NextChunk != 1 {
		t.Fatalf("resume state: %+v", reopened)
	}
	requireStatus(t, putChunk(r, chunkPath(up.UploadID, 1), payload[testChunkBytes:]), http.StatusOK)
	completeURL := "/api/imports/uploads/" + itoa(up.UploadID) + "/complete"
	requireStatus(t, performRequest(r, http.MethodPost, completeURL, nil), http.StatusAccepted)
	requireStatus(t, performRequest(r, http.MethodPost, completeURL, nil), http.StatusAccepted)
	commitTestPack(t, r, retained)

	cancelled := open("cancel")
	expired := open("expired")
	openSession := open("active")
	for _, p := range []struct {
		s    testPackSession
		data string
	}{{cancelled, "cancel"}, {expired, "expired"}, {openSession, "active"}} {
		requireStatus(t, putChunk(r, p.s.file(0), []byte(p.data)), http.StatusNoContent)
	}
	abandoned := openTestPack(t, r, packInput{Name: "Partial", Files: []packInputFile{
		{Path: "small.txt", Size: 7}, {Path: "unfinished.bin", Size: 16},
	}})
	openReq := performRequest(r, http.MethodPost, abandoned.file(1)+"/multipart", map[string]string{"sha256": hexSum([]byte("other chunk data"))})
	requireStatus(t, openReq, http.StatusOK)
	unfinished := jsonResponse[uploadSessionResponse](t, openReq)
	requireStatus(t, putChunk(r, chunkPath(unfinished.UploadID, 0), []byte("other ch")), http.StatusOK)
	requireStatus(t, performRequest(r, http.MethodDelete, abandoned.route(), nil), http.StatusNoContent)
	requireStatus(t, putChunk(r, chunkPath(unfinished.UploadID, 1), []byte("unk data")), http.StatusConflict)
	assertUploadClosed(t, db, store, unfinished.UploadID, models.UploadAborted)

	expiring := openTestPack(t, r, packInput{Name: "Expiring", Files: []packInputFile{{Path: "unfinished.bin", Size: 16}}})
	expiringReq := performRequest(r, http.MethodPost, expiring.file(0)+"/multipart", map[string]string{"sha256": hexSum([]byte("more chunk bytes"))})
	requireStatus(t, expiringReq, http.StatusOK)
	expiringUpload := jsonResponse[uploadSessionResponse](t, expiringReq)
	requireStatus(t, putChunk(r, chunkPath(expiringUpload.UploadID, 0), []byte("more chu")), http.StatusOK)
	requireStatus(t, performRequest(r, http.MethodDelete, cancelled.route(), nil), http.StatusNoContent)
	now := time.Now().UTC()
	if err := db.Model(&models.PackSession{}).Where("id IN ?", []uint{expired.ID, expiring.ID}).Update("expires_at", now.Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := uploads.SweepOnce(context.Background(), db, store, now); err != nil {
		t.Fatal(err)
	}
	assertUploadClosed(t, db, store, expiringUpload.UploadID, models.UploadExpired)
	requireStatus(t, putChunk(r, cancelled.file(0), []byte("cancel")), http.StatusConflict)
	requireStatus(t, putChunk(r, expired.file(0), []byte("expired")), http.StatusConflict)
	orphans, err := cleanup.FindOrphans(context.Background(), store, db, 0, now.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]bool{}
	for _, entry := range orphans {
		if entry.Prefix == storage.Blobs {
			got[entry.Key] = true
		}
	}
	want := map[string]bool{hexSum([]byte("cancel")): true, hexSum([]byte("expired")): true}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("orphan sweep: got %v, want %v", got, want)
	}
}

func assertUploadClosed(t *testing.T, db *gorm.DB, store storage.Service, id uint, status string) {
	t.Helper()
	var s models.UploadSession
	if err := db.First(&s, id).Error; err != nil || s.Status != status {
		t.Fatalf("upload %d: status %q, want %q, err=%v", id, s.Status, status, err)
	}
	if _, err := store.ResumeMultipart(t.Context(), storage.Blobs, s.Sha256, s.BackendUploadID); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("multipart data still exists after %s: %v", status, err)
	}
}

func TestCustomPack_ProcessesFilesAndRetainsUsablePreviews(t *testing.T) {
	h, db, _ := newChunkedHandler(t)
	u := seedUser(t, db, "pack-processing@example.com")
	seedLibraryAndSwitch(t, h, u)
	r := setupRouter(h, u)
	art := tinyPNG(t)
	vector := []byte(`<svg viewBox="0 0 10 10" xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10" fill="red"/></svg>`)
	input := openTestPack(t, r, packInput{Name: "Foliage processing", Files: []packInputFile{
		{Path: "LICENSE.txt", Size: int64(len(mitLicenceText))},
		{Path: "art.png", Size: int64(len(art)), ContentType: "image/png"},
		{Path: "art.svg", Size: int64(len(vector)), ContentType: "image/svg+xml"},
	}})
	for i, data := range [][]byte{[]byte(mitLicenceText), art, vector} {
		requireStatus(t, putChunk(r, input.file(i), data), http.StatusNoContent)
	}
	pack := commitTestPack(t, r, input)
	assetURL := "/api/assets/" + itoa(pack.AssetID)
	detail := jsonResponse[assetDetailView](t, performGET(r, assetURL))
	if detail.Licence == nil || detail.Licence.DetectedType != "MIT" || detail.ThumbnailObjectKey == "" {
		t.Fatalf("pack has no detected licence or thumbnail: %+v", detail)
	}
	getPreview := func(version uint) models.AssetFile {
		t.Helper()
		var file models.AssetFile
		err := db.Where("asset_version_id = ? AND relative_path = ?", version, "art.svg").First(&file).Error
		if err != nil || file.PreviewObjectKey == "" || file.PreviewStatus != "done" || file.PreviewUpdatedAt == nil {
			t.Fatalf("pack preview did not render: %+v err=%v", file, err)
		}
		return file
	}
	original := getPreview(pack.VersionID)
	edit := openTestPack(t, r, packInput{
		AssetID: &pack.AssetID, BaseVersionID: &pack.VersionID,
		Files: []packInputFile{{Path: "empty.txt"}},
	})
	requireStatus(t, putChunk(r, edit.file(0), nil), http.StatusNoContent)
	current := commitTestPack(t, r, edit)
	inherited := getPreview(current.VersionID)
	if inherited.PreviewObjectKey != original.PreviewObjectKey || !inherited.PreviewUpdatedAt.Equal(*original.PreviewUpdatedAt) {
		t.Fatalf("usable preview did not carry across versions: %+v to %+v", original, inherited)
	}
	list := performGET(r, "/api/assets?q=foliage&package_kind=custom")
	requireStatus(t, list, http.StatusOK)
	if !strings.Contains(list.Body.String(), "Foliage processing") {
		t.Fatalf("custom pack missing from search: %s", list.Body.String())
	}
}

// Cancelling a pack must not wait for transfers in flight, and nothing they
// send after the cancel may be recorded or left in multipart storage.
func TestCustomPack_CancelDoesNotWaitForTransfers(t *testing.T) {
	h, db, store := newChunkedHandler(t)
	u := seedUser(t, db, "pack-cancel@example.com")
	seedLibraryAndSwitch(t, h, u)
	r := setupRouter(h, u)
	payload := []byte("two chunks worth")
	pack := openTestPack(t, r, packInput{Name: "Slow", Files: []packInputFile{
		{Path: "small.txt", Size: 5}, {Path: "large.bin", Size: int64(len(payload))},
	}})
	w := performRequest(r, http.MethodPost, pack.file(1)+"/multipart", map[string]string{"sha256": hexSum(payload)})
	requireStatus(t, w, http.StatusOK)
	upload := jsonResponse[uploadSessionResponse](t, w)

	slowPut := func(path string, first []byte) (*io.PipeWriter, <-chan int) {
		body, sender := io.Pipe()
		done := make(chan int, 1)
		go func() {
			req := httptest.NewRequest(http.MethodPut, path, body)
			rec := httptest.NewRecorder()
			r.ServeHTTP(rec, req)
			done <- rec.Code
		}()
		if _, err := sender.Write(first); err != nil {
			t.Fatal(err)
		}
		return sender, done
	}
	smallSender, smallDone := slowPut(pack.file(0), []byte("sm"))
	partSender, partDone := slowPut(chunkPath(upload.UploadID, 0), payload[:2])

	cancelled := make(chan int, 1)
	go func() { cancelled <- performRequest(r, http.MethodDelete, pack.route(), nil).Code }()
	select {
	case code := <-cancelled:
		if code != http.StatusNoContent {
			t.Fatalf("cancel: status %d", code)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("cancel waited for the uploads in flight")
	}

	for _, tc := range []struct {
		sender *io.PipeWriter
		rest   []byte
		done   <-chan int
	}{{smallSender, []byte("all"), smallDone}, {partSender, payload[2:testChunkBytes], partDone}} {
		if _, err := tc.sender.Write(tc.rest); err != nil {
			t.Fatal(err)
		}
		if err := tc.sender.Close(); err != nil {
			t.Fatal(err)
		}
		if code := <-tc.done; code != http.StatusConflict {
			t.Fatalf("upload after cancel: status %d, want %d", code, http.StatusConflict)
		}
	}
	var recorded int64
	if err := db.Model(&models.PackFile{}).Where("pack_session_id = ? AND object_key <> ''", pack.ID).Count(&recorded).Error; err != nil {
		t.Fatal(err)
	}
	if recorded != 0 {
		t.Fatalf("%d files recorded after the cancel", recorded)
	}
	assertUploadClosed(t, db, store, upload.UploadID, models.UploadAborted)
}

// A file sent whole after its multipart upload was opened must not leave that
// multipart upload open once the pack is saved. Cancelling after the save
// keeps the pack and reports it.
func TestCustomPack_FinaliseClosesUnusedMultipart(t *testing.T) {
	h, db, store := newChunkedHandler(t)
	u := seedUser(t, db, "pack-mixed@example.com")
	seedLibraryAndSwitch(t, h, u)
	r := setupRouter(h, u)
	data := []byte("whole file")
	pack := openTestPack(t, r, packInput{Name: "Mixed", Files: []packInputFile{{Path: "file.bin", Size: int64(len(data))}}})
	w := performRequest(r, http.MethodPost, pack.file(0)+"/multipart", map[string]string{"sha256": hexSum(data)})
	requireStatus(t, w, http.StatusOK)
	upload := jsonResponse[uploadSessionResponse](t, w)
	requireStatus(t, putChunk(r, chunkPath(upload.UploadID, 0), data[:testChunkBytes]), http.StatusOK)
	requireStatus(t, putChunk(r, pack.file(0), data), http.StatusNoContent)

	saved := commitTestPack(t, r, pack)
	assertUploadClosed(t, db, store, upload.UploadID, models.UploadAborted)

	late := performRequest(r, http.MethodDelete, pack.route(), nil)
	requireStatus(t, late, http.StatusOK)
	if got := jsonResponse[packResult](t, late); got != saved {
		t.Fatalf("cancel after save: got %+v, want %+v", got, saved)
	}
}
