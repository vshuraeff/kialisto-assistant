package plugin

import (
	"strings"

	"github.com/vshuraeff/kialisto-assistant/pkg/store"
)

type usageRecord struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

func labelUsage(tx *store.Tx, c recordCaller, q usageQuery, groups []*usageGroup) error {
	if len(groups) == 0 {
		return nil
	}
	owner := c.sub
	if q.admin {
		owner = groups[0].owner
	}
	ids := make([]string, 0, len(groups))
	for _, g := range groups {
		ids = append(ids, g.Conversation)
	}
	labels, err := tx.UsageLabels(c.org, store.LongKey(owner), ids)
	if err != nil {
		return err
	}
	var untitled []store.Label
	for _, g := range groups {
		label := labels[g.Conversation]
		switch {
		case label.DeletedMS != 0:
			g.Deleted = &digestLabel{Title: label.Title, Digest: label.Digest, DeletedMS: label.DeletedMS}
		case label.ID != "" && !q.admin:
			g.Record = &usageRecord{ID: string(label.ID), Title: label.Title}
		case q.admin:
			g.Title = strings.TrimSpace(label.Title)
			if g.Title == "" {
				untitled = append(untitled, store.Label(g.Conversation))
			}
		}
	}
	if len(untitled) == 0 {
		return nil
	}
	first, err := tx.FirstUsage(c.org, store.LongKey(owner), untitled)
	if err != nil {
		return err
	}
	for _, g := range groups {
		if stamp, ok := first[store.Label(g.Conversation)]; ok {
			g.Start = &stamp
		}
	}
	return nil
}
