package api

import (
	"context"
	"errors"

	"jasync/server/internal/store"
)

// Folder revision REST paths are deliberately separate from legacy paths.
// The backend rechecks the active mode and device declaration in each vault
// transaction; the adapter never falls back to legacy methods.
type folderRevisionBackend interface {
	ApplyFolderV4(context.Context, store.Operation) (int64, error)
	ChangesFolderV4(context.Context, string, string, int64, int) ([]store.Revision, error)
	SnapshotPageFolderV4(context.Context, string, string, *int64, *string) (int64, []store.Revision, error)
	RevisionFolderV4(context.Context, string, string, int64) (store.Revision, error)
	HistoryFolderV4(context.Context, string, string, string, int64) ([]store.Revision, error)
	CancelOperationFolderV4(context.Context, string, string, string) error
	VerifyCancellationFolderV4(context.Context, string, string, string) error
}
type folderEventBackend interface {
	DeviceActiveFolderV4(context.Context, string, string) (bool, error)
}
type folderCursorBackend interface {
	VaultCursorFolderV4(context.Context, string, string) (int64, error)
}

var errFolderBackendUnavailable = errors.New("folder revision backend unavailable")

type folderRevisionAdapter struct {
	Backend
	folder folderRevisionBackend
	event  folderEventBackend
	cursor folderCursorBackend
}

func (a folderRevisionAdapter) VaultCursor(ctx context.Context, v, d string) (int64, error) {
	if a.cursor == nil {
		return 0, errFolderBackendUnavailable
	}
	return a.cursor.VaultCursorFolderV4(ctx, v, d)
}

func (a folderRevisionAdapter) DeviceActive(ctx context.Context, v, d string) (bool, error) {
	if a.event == nil {
		return false, errFolderBackendUnavailable
	}
	return a.event.DeviceActiveFolderV4(ctx, v, d)
}

func (a folderRevisionAdapter) Apply(ctx context.Context, op store.Operation) (int64, error) {
	if a.folder == nil {
		return 0, errFolderBackendUnavailable
	}
	return a.folder.ApplyFolderV4(ctx, op)
}
func (a folderRevisionAdapter) Changes(ctx context.Context, v, d string, c int64, n int) ([]store.Revision, error) {
	if a.folder == nil {
		return nil, errFolderBackendUnavailable
	}
	return a.folder.ChangesFolderV4(ctx, v, d, c, n)
}
func (a folderRevisionAdapter) SnapshotPage(ctx context.Context, v, d string, c *int64, f *string) (int64, []store.Revision, error) {
	if a.folder == nil {
		return 0, nil, errFolderBackendUnavailable
	}
	return a.folder.SnapshotPageFolderV4(ctx, v, d, c, f)
}
func (a folderRevisionAdapter) Revision(ctx context.Context, v, d string, c int64) (store.Revision, error) {
	if a.folder == nil {
		return store.Revision{}, errFolderBackendUnavailable
	}
	return a.folder.RevisionFolderV4(ctx, v, d, c)
}
func (a folderRevisionAdapter) History(ctx context.Context, v, d, f string, c int64) ([]store.Revision, error) {
	if a.folder == nil {
		return nil, errFolderBackendUnavailable
	}
	return a.folder.HistoryFolderV4(ctx, v, d, f, c)
}
func (a folderRevisionAdapter) CancelOperation(ctx context.Context, v, d, o string) error {
	if a.folder == nil {
		return errFolderBackendUnavailable
	}
	return a.folder.CancelOperationFolderV4(ctx, v, d, o)
}
func (a folderRevisionAdapter) VerifyCancellation(ctx context.Context, v, d, o string) error {
	if a.folder == nil {
		return errFolderBackendUnavailable
	}
	return a.folder.VerifyCancellationFolderV4(ctx, v, d, o)
}
