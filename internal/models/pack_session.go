package models

import (
	"encoding/json"
	"time"
)

// PackSession tracks one atomic creation or revision of a custom pack.
type PackSession struct {
	ID            uint
	LibraryID     uint
	UserID        uint
	Status        string
	Name          string
	TagPaths      json.RawMessage `gorm:"type:jsonb"`
	RemoveIDs     json.RawMessage `gorm:"type:jsonb"`
	TargetAssetID *uint
	BaseVersionID *uint
	AssetID       *uint
	VersionID     *uint
	ExpiresAt     time.Time
	CreatedAt     time.Time
	UpdatedAt     time.Time
}

// PackFile is one manifest entry whose blob is live while the session is open.
type PackFile struct {
	ID            uint
	PackSessionID uint
	RelativePath  string
	ContentType   string
	SizeBytes     int64
	ObjectKey     string
}

// PackDownloadTicket authorises one native browser download of a saved version.
type PackDownloadTicket struct {
	TokenHash      string `gorm:"primaryKey"`
	LibraryID      uint
	UserID         uint
	AssetVersionID uint
	ExpiresAt      time.Time
}
