package plugin

import (
	"testing"

	"github.com/vshuraeff/kialisto-assistant/pkg/contract"
)

func TestIncompatiblePick(t *testing.T) {
	models := []contract.Model{{ID: "picked"}, {ID: "other", Incompatible: true}}
	if incompatiblePick("picked", models) != errNoCompatibleModels {
		t.Fatal("all other models are incompatible")
	}
	models = append(models, contract.Model{ID: "unknown"})
	if incompatiblePick("picked", models) != errModelIncompatible {
		t.Fatal("a model with unknown capabilities can still be picked")
	}
}
