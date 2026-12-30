package flow

// maestro-d: init scripts, which the browser runs before every document.

// AddInitScriptStep adds a script the browser runs in each new document of every tab before the document's own scripts, from the next document on. A script of the session with the same name is replaced; the new one runs last. The browser (cdp) only; other drivers answer UNSUPPORTED.
type AddInitScriptStep struct {
	BaseStep  `yaml:",inline"`
	Name      string `yaml:"name"`      // What removeInitScript, or a later addInitScript, names the script by
	Script    string `yaml:"script"`    // The script, given to the browser as written: ${...} is not expanded
	File      string `yaml:"file"`      // A file that holds the script, in place of script.
	AllFrames bool   `yaml:"allFrames"` // Run it in every frame, not only in each tab's top document
}

// Describe names the script, never its text.
func (s *AddInitScriptStep) Describe() string { return "addInitScript: " + s.Name }

// RemoveInitScriptStep removes an init script by its name, from the next document on. The browser (cdp) only; other drivers answer UNSUPPORTED.
type RemoveInitScriptStep struct {
	BaseStep `yaml:",inline"`
	Name     string `yaml:"name"` // The script's name
}

// Describe names the script.
func (s *RemoveInitScriptStep) Describe() string { return "removeInitScript: " + s.Name }
