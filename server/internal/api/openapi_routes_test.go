package api

import (
	"bufio"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"testing"
)

// This checks route coverage only; it is not an OpenAPI schema validator.
func TestOpenAPIRoutesMatchServer(t *testing.T) {
	_, here, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("test source path unavailable")
	}
	dir := filepath.Dir(here)
	routes := map[string]bool{}
	for _, source := range []string{filepath.Join(dir, "api.go"), filepath.Join(dir, "../../cmd/jasync-api/main.go")} {
		file, err := parser.ParseFile(token.NewFileSet(), source, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		ast.Inspect(file, func(node ast.Node) bool {
			call, ok := node.(*ast.CallExpr)
			if !ok || len(call.Args) == 0 {
				return true
			}
			selector, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || selector.Sel.Name != "HandleFunc" {
				return true
			}
			owner, ok := selector.X.(*ast.Ident)
			if !ok || owner.Name != "mux" {
				return true
			}
			literal, ok := call.Args[0].(*ast.BasicLit)
			if !ok || literal.Kind != token.STRING {
				t.Errorf("nonliteral route in %s", source)
				return true
			}
			route, err := strconv.Unquote(literal.Value)
			if err != nil {
				t.Error(err)
				return true
			}
			if routes[route] {
				t.Errorf("duplicate route %s", route)
			}
			routes[route] = true
			return true
		})
	}
	if len(routes) == 0 {
		t.Fatal("no server routes found")
	}
	doc, err := os.Open(filepath.Join(dir, "../../../docs/api/openapi.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	defer doc.Close()
	pathLine := regexp.MustCompile(`^  (/[^:]+):$`)
	methodLine := regexp.MustCompile(`^    (get|post|put|patch|delete):$`)
	spec := map[string]bool{}
	pathsSeen := map[string]bool{}
	inPaths := false
	path := ""
	scanner := bufio.NewScanner(doc)
	for scanner.Scan() {
		line := scanner.Text()
		if line == "paths:" {
			inPaths = true
			continue
		}
		if inPaths && line == "components:" {
			break
		}
		if !inPaths {
			continue
		}
		if match := pathLine.FindStringSubmatch(line); match != nil {
			path = match[1]
			if pathsSeen[path] {
				t.Errorf("duplicate OpenAPI path %s", path)
			}
			pathsSeen[path] = true
			continue
		}
		if match := methodLine.FindStringSubmatch(line); match != nil {
			if path == "" {
				t.Fatal("OpenAPI method has no path")
			}
			route := strings.ToUpper(match[1]) + " " + path
			if spec[route] {
				t.Errorf("duplicate OpenAPI operation %s", route)
			}
			spec[route] = true
		}
	}
	if err = scanner.Err(); err != nil {
		t.Fatal(err)
	}
	if len(spec) == 0 {
		t.Fatal("no OpenAPI operations found")
	}
	for route := range routes {
		if !spec[route] {
			t.Errorf("server route missing from OpenAPI: %s", route)
		}
	}
	for route := range spec {
		if !routes[route] {
			t.Errorf("OpenAPI operation missing from server: %s", route)
		}
	}
}
