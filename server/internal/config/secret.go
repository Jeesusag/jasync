package config

import (
	"errors"
	"os"
	"strings"
)

// Secret accepts exactly one of NAME and NAME_FILE, without including values in errors.
func Secret(name string) (string, error) {
	value, path := os.Getenv(name), os.Getenv(name+"_FILE")
	if value != "" && path != "" {
		return "", errors.New("conflicting secret configuration")
	}
	if path != "" {
		b, err := os.ReadFile(path)
		if err != nil {
			return "", errors.New("cannot read secret file")
		}
		value = strings.TrimRight(string(b), "\r\n")
	}
	if value == "" {
		return "", errors.New("missing secret configuration")
	}
	return value, nil
}
