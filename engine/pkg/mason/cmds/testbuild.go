package cmds

import (
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
)

var runID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// branchRuns is how many of a branch's newest succeeded runs FetchBuild
// reads without a project, to see whether more than one project has it.
const branchRuns = 20

// FetchBuild downloads the build mason test --build ref names into dir and
// returns its path. ref is a run's id, or a branch, whose newest succeeded
// run is used: in project when it is given, else the branch must name one
// project's runs only, as several projects can share a branch name. The
// build comes from where's Target, else MASON_TARGET, MASON_URL or the
// builds default, over HTTPS only, with where's KeyFile and Pin (mason
// test's --key-file and --pin) in place of the key and pin found there,
// as the flows get them. A run that published several builds is narrowed
// by platform (the engine's --platform) when it is given.
func FetchBuild(c *cli.Context, version, ref, project string, where client.Options, platform, dir string) (string, error) {
	env := envOf(c, version)
	ep, err := client.Resolve(client.Options{Target: where.Target, KeyFile: where.KeyFile, Pin: where.Pin, Getenv: env.Getenv, Home: env.Home})
	if err != nil {
		return "", err
	}
	r, err := openHTTPS(env, ep, "mason test --build")
	if err != nil {
		return "", err
	}
	run := ref
	if runID.MatchString(ref) {
		var found struct {
			ID      string `json:"id"`
			Project string `json:"project"`
		}
		if err := r.json("GET", "/api/v2/runs/"+ref, nil, &found); err != nil {
			return "", err
		}
		if found.ID == "" {
			return "", fmt.Errorf("no run %s", ref)
		}
		if project != "" && found.Project != project {
			return "", fmt.Errorf("run %s is project %s's, not %s", ref, found.Project, project)
		}
	} else {
		var newest []struct {
			ID      string `json:"id"`
			Project string `json:"project"`
		}
		q := url.Values{"branch": {ref}, "status": {"succeeded"}, "limit": {"1"}}
		if project != "" {
			q.Set("project", project)
		} else {
			// The master limits before it drops the runs the key may not
			// read, so one row could be another project's, or none.
			q.Set("limit", fmt.Sprint(branchRuns))
		}
		if err := r.json("GET", "/api/v2/runs?"+q.Encode(), nil, &newest); err != nil {
			return "", err
		}
		if len(newest) == 0 {
			if project != "" {
				return "", fmt.Errorf("no succeeded run on branch %s in project %s", ref, project)
			}
			return "", fmt.Errorf("no succeeded run on branch %s among its newest %d: give --project to look in one project", ref, branchRuns)
		}
		var projects []string
		for _, run := range newest {
			if !slices.Contains(projects, run.Project) {
				projects = append(projects, run.Project)
			}
		}
		if len(projects) > 1 {
			slices.Sort(projects)
			return "", usagef("branch %s has succeeded runs in projects %s: choose one with --project", ref, strings.Join(projects, ", "))
		}
		run = newest[0].ID
	}
	var published []build
	if err := r.json("GET", "/api/v2/builds?"+url.Values{"run": {run}, "limit": {"500"}}.Encode(), nil, &published); err != nil {
		return "", err
	}
	var choice []build
	for _, b := range published {
		if platform == "" || strings.EqualFold(b.Platform, platform) {
			choice = append(choice, b)
		}
	}
	switch {
	case len(choice) == 0 && platform != "":
		return "", fmt.Errorf("run %s published no %s build", run, platform)
	case len(choice) == 0:
		return "", fmt.Errorf("run %s published no build", run)
	case len(choice) > 1:
		var names []string
		for _, b := range choice {
			names = append(names, fmt.Sprintf("%d (%s %s %s)", b.ID, b.App, b.target(), b.Format))
		}
		return "", fmt.Errorf("run %s published %d builds: %s. Choose one with --platform, or download one with mason builds download <id> and give it as --app-file",
			run, len(choice), strings.Join(names, ", "))
	}
	return r.download(choice[0], "", dir)
}
