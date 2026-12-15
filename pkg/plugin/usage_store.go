package plugin

import (
	"context"
	"errors"
	"time"

	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

type usageMaintenanceStore interface {
	RollupUsage(context.Context, int64, int64) (int, error)
	Write(context.Context, func(*store.Tx) error) error
}

func rollupUsage(ctx context.Context, db usageMaintenanceStore, org int64, cutoff time.Time) error {
	cutoffMS := cutoff.UnixMilli()
	retryBusy := func(step func(context.Context) error) error {
		run := func() error {
			work, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancel()
			return step(work)
		}
		err := run()
		if store.Class(err) == "busy" {
			return run()
		}
		return err
	}

	rollupErr := retryBusy(func(ctx context.Context) error {
		_, err := db.RollupUsage(ctx, org, cutoffMS)
		return err
	})
	pruneErr := retryBusy(func(ctx context.Context) error {
		return db.Write(ctx, func(tx *store.Tx) error {
			return tx.PruneUsageGaps(org, cutoffMS)
		})
	})
	purgeErr := retryBusy(func(ctx context.Context) error {
		return db.Write(ctx, func(tx *store.Tx) error {
			_, err := tx.PurgeExpired(org, cutoffMS)
			return err
		})
	})
	return errors.Join(rollupErr, pruneErr, purgeErr)
}
