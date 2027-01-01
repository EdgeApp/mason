package netshape

// secrets.go: {{secret:NAME}} in a shaping call. config.json's secretsFile
// names a JSON object of NAME to value (mode 0600, like config.json). masond
// writes it with CONDITIONER_RELAY alone, its relay's token, which the calls
// it writes for a UDM conditioner's devices name; a config.json written by
// hand for a local daemon may name its own. The value is filled in when the
// call is sent and never reaches a log line, an error or a listing.

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
)

// secretOpen starts a secret placeholder.
const secretOpen = "{{secret:"

// secretName is a secret's name.
var secretName = regexp.MustCompile(`^[A-Z][A-Z0-9_]{0,63}$`)

// secretPlaceholder matches {{secret:NAME}}, with any name, so a malformed
// one is found and refused at load.
var secretPlaceholder = regexp.MustCompile(`\{\{secret:([^}]*)\}\}`)

// SecretError is a secret a call names that this node does not have.
type SecretError struct{ Name string }

func (e *SecretError) Error() string {
	return fmt.Sprintf("secret %s is not set on this node", e.Name)
}

// checkSecretsMode refuses a secrets file others may read. A missing one
// passes: it is missed when a call needs it.
func checkSecretsMode(path string) error {
	info, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("secretsFile: %w", err)
	}
	if perm := info.Mode().Perm(); goos != "windows" && perm&0o077 != 0 {
		return fmt.Errorf("secretsFile %s: mode %04o is readable by others; chmod 600 it", path, perm)
	}
	return nil
}

// ReadSecrets reads a secrets file: {"NAME": "value", …}. A missing file
// holds no secret. An error names the file, never a value.
func ReadSecrets(path string) (map[string]string, error) {
	if path == "" {
		return map[string]string{}, nil
	}
	if err := checkSecretsMode(path); err != nil {
		return nil, err
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return map[string]string{}, nil
	}
	if err != nil {
		return nil, fmt.Errorf("secretsFile: %w", err)
	}
	var out map[string]string
	if err := json.Unmarshal(data, &out); err != nil || out == nil {
		return nil, fmt.Errorf("secretsFile %s is not a JSON object of names to strings", path)
	}
	return out, nil
}

// usesSecrets reports whether a call names any secret.
func usesSecrets(c *Call) bool {
	if secretPlaceholder.MatchString(c.URL) {
		return true
	}
	for _, h := range c.Headers {
		if secretPlaceholder.MatchString(h) {
			return true
		}
	}
	return bodyUsesSecrets(c.Body)
}

func bodyUsesSecrets(v any) bool {
	switch t := v.(type) {
	case string:
		return secretPlaceholder.MatchString(t)
	case map[string]any:
		for _, e := range t {
			if bodyUsesSecrets(e) {
				return true
			}
		}
	case []any:
		for _, e := range t {
			if bodyUsesSecrets(e) {
				return true
			}
		}
	}
	return false
}
