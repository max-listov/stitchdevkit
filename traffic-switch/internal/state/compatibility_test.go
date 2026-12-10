package state

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"trafficswitch/internal/testkit"
)

// A binary rolled back by one release reads the state the newer one wrote, and the reader is
// strict, so the rule has two halves a test can hold. Every schema this binary reads has a frozen
// file in testdata, and this binary reads each of them. And the fields of the schema it writes are
// the frozen list of that schema: a field added under the same name would be refused by the
// previous binary as unknown, so a new field is a new schema, read beside the old one for a release
// before it is written.

func frozen(t *testing.T, schema, ext string) string {
	t.Helper()
	return filepath.Join("testdata", strings.ReplaceAll(schema, "/", "-")+ext)
}

func TestEverySchemaThisBinaryReadsHasAFrozenFileItReads(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	if !slices.Contains(ReadableSchemas, Schema) {
		t.Fatalf("this binary writes %q and does not read it", Schema)
	}
	for _, schema := range ReadableSchemas {
		path := frozen(t, schema, ".json")
		file, found, err := (Store{Path: path}).Load()
		if err != nil || !found || file.Schema != schema || len(file.Services) == 0 {
			t.Fatalf("the frozen %s is not read: %+v %v %v", path, file, found, err)
		}
	}
	all, _ := filepath.Glob(filepath.Join("testdata", "traffic-switch-state-v*.json"))
	files := slices.DeleteFunc(all, func(file string) bool { return strings.HasSuffix(file, ".fields.json") })
	if len(files) != len(ReadableSchemas) {
		t.Fatalf("testdata freezes %v, and this binary reads %v: a schema no binary reads any more leaves with its reader", files, ReadableSchemas)
	}
}

// fields lists the JSON keys of a type as paths, the way the frozen list writes them.
func fields(prefix string, typ reflect.Type) []string {
	for typ.Kind() == reflect.Pointer || typ.Kind() == reflect.Slice {
		if typ.Kind() == reflect.Slice && typ.Elem().Kind() != reflect.Struct && typ.Elem().Kind() != reflect.Pointer {
			return nil
		}
		if typ.Kind() == reflect.Slice {
			prefix += "[]"
		}
		typ = typ.Elem()
	}
	if typ.Kind() != reflect.Struct {
		return nil
	}
	var out []string
	for i := range typ.NumField() {
		name, _, _ := strings.Cut(typ.Field(i).Tag.Get("json"), ",")
		path := strings.TrimPrefix(prefix+"."+name, ".")
		nested := fields(path, typ.Field(i).Type)
		if nested == nil {
			out = append(out, path)
		}
		out = append(out, nested...)
	}
	return out
}

func TestTheFieldsThisBinaryWritesAreTheFrozenFieldsOfItsSchema(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	raw, err := os.ReadFile(frozen(t, Schema, ".fields.json"))
	var want []string
	if err == nil {
		err = json.Unmarshal(raw, &want)
	}
	if err != nil {
		t.Fatalf("%s has no frozen field list: %v", Schema, err)
	}
	got := fields("", reflect.TypeOf(File{}))
	if !slices.Equal(got, want) {
		t.Fatalf("this binary writes %v under %s, which froze %v: a binary of the previous release refuses an unknown field, so a new field is a new schema (read it beside %s for one release, then write it)", got, Schema, want, Schema)
	}
}
