package api

import (
	"archive/zip"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"mime"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/thomas-elliott/damson/internal/auth"
	"github.com/thomas-elliott/damson/internal/models"
	"github.com/thomas-elliott/damson/internal/storage"
)

const packDownloadCookie = "damson_pack_download"

func packTicketHash(selector, secret string) string {
	sum := sha256.Sum256([]byte(selector + secret))
	return hex.EncodeToString(sum[:])
}

func (h *Handler) postPackDownload(c *gin.Context) {
	assetID, ok := parseIDParam(c, "id")
	if !ok {
		return
	}
	versionID, ok := parseIDParam(c, "vid")
	if !ok {
		return
	}
	lib := getLibrary(c)
	user := auth.GetUser(c)
	db := h.db.WithContext(c.Request.Context())
	var version models.AssetVersion
	err := db.Joins("JOIN assets a ON a.id = asset_versions.asset_id").
		Where("asset_versions.id = ? AND a.id = ? AND a.library_id = ? AND asset_versions.package_kind = ?",
			versionID, assetID, lib.ID, models.PackageKindCustom).First(&version).Error
	if err != nil {
		respondGORM(c, err, "custom pack version not found")
		return
	}

	selector, secret := rand.Text(), rand.Text()
	ticket := models.PackDownloadTicket{
		TokenHash: packTicketHash(selector, secret), LibraryID: lib.ID, UserID: user.ID,
		AssetVersionID: versionID, ExpiresAt: time.Now().UTC().Add(time.Minute),
	}
	if err := db.Create(&ticket).Error; err != nil {
		respond500(c, err)
		return
	}
	url := "/api/pack-download/" + selector
	http.SetCookie(c.Writer, &http.Cookie{
		Name: packDownloadCookie, Value: secret, Path: url, MaxAge: 60,
		HttpOnly: true, Secure: c.Request.TLS != nil || c.GetHeader("X-Forwarded-Proto") == "https",
		SameSite: http.SameSiteStrictMode,
	})
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, gin.H{"url": url})
}

func (h *Handler) getPackDownload(c *gin.Context) {
	c.Header("Cache-Control", "private, no-store")
	secret, err := c.Cookie(packDownloadCookie)
	if err != nil {
		respond404(c, "download expired or unavailable")
		return
	}
	selector := c.Param("ticket")
	db := h.db.WithContext(c.Request.Context())
	var ticket models.PackDownloadTicket
	res := db.Raw(`DELETE FROM pack_download_tickets AS t
		WHERE t.token_hash = ? AND t.expires_at > now()
		AND EXISTS (SELECT 1 FROM library_memberships m WHERE m.library_id = t.library_id AND m.user_id = t.user_id)
		RETURNING t.*`, packTicketHash(selector, secret)).Scan(&ticket)
	if res.Error != nil {
		respond500(c, res.Error)
		return
	}
	if res.RowsAffected == 0 {
		respond404(c, "download expired or unavailable")
		return
	}
	var asset models.Asset
	err = db.Model(&models.Asset{}).
		Joins("JOIN asset_versions v ON v.asset_id = assets.id").
		Where("v.id = ? AND assets.library_id = ? AND v.package_kind = ?", ticket.AssetVersionID, ticket.LibraryID, models.PackageKindCustom).
		First(&asset).Error
	if err != nil {
		respondGORM(c, err, "custom pack version not found")
		return
	}
	var files []models.AssetFile
	err = db.Where("asset_version_id = ?", ticket.AssetVersionID).Order("relative_path").Find(&files).Error
	if err != nil {
		respond500(c, err)
		return
	}
	if h.storage == nil {
		respond500(c, errStorageNotConfigured)
		return
	}

	name := sanitiseFilename(strings.ReplaceAll(strings.ReplaceAll(asset.Name, "/", "_"), "\\", "_")) + ".zip"
	c.Header("Content-Type", "application/zip")
	c.Header("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name}))
	writer := zip.NewWriter(c.Writer)
	for _, f := range files {
		if err := h.writePackZipEntry(c, writer, f); err != nil {
			if !c.Writer.Written() {
				c.Writer.Header().Del("Content-Disposition")
				c.Writer.Header().Del("Content-Type")
				respond500(c, err)
			} else {
				_ = c.Error(err)
			}
			return
		}
	}
	if err := writer.Close(); err != nil {
		_ = c.Error(err)
	}
}

func (h *Handler) writePackZipEntry(c *gin.Context, writer *zip.Writer, f models.AssetFile) error {
	blob, err := h.storage.Get(c.Request.Context(), storage.Blobs, f.ObjectKey)
	if err != nil {
		return err
	}
	defer blob.Close()
	entry, err := writer.CreateHeader(&zip.FileHeader{Name: f.RelativePath, Method: zip.Store})
	if err != nil {
		return err
	}
	n, err := io.Copy(entry, blob)
	if err == nil && n != f.SizeBytes {
		return fmt.Errorf("pack file %d: expected %d bytes, read %d", f.ID, f.SizeBytes, n)
	}
	return err
}
