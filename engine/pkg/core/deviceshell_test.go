package core

import (
	"errors"
	"strings"
	"testing"
)

// dumpsysSingle is `dumpsys package com.example.app` for a user-installed
// app: sections before Packages:, one package block, sections after it.
const dumpsysSingle = `Activity Resolver Table:
  Non-Data Actions:
      android.intent.action.MAIN:
        5f1a2b3 com.example.app/.MainActivity filter 4c5d6e7

Key Set Manager:
  [com.example.app]
      Signing KeySets: 12

Packages:
  Package [com.example.app] (a1b2c3d):
    appId=10321
    pkg=Package{e4f5a6b com.example.app}
    versionCode=4203 minSdk=24 targetSdk=35
    minExtensionVersions=[]
    versionName=4.20.3
    timeStamp=2026-11-30 10:12:40
    lastUpdateTime=2026-11-30 10:12:44
    installerPackageName=com.android.vending
    User 0: ceDataInode=4625 installed=true hidden=false
      firstInstallTime=2026-10-01 08:00:01
      uninstallReason=0

Queries:
  system apps queryable: false
  versionName=9.9.9
`

// dumpsysUpdatedSystem is an updated system app: the installed update's
// block first, then the factory version's under Hidden system packages.
const dumpsysUpdatedSystem = `Packages:
  Package [com.example.browser] (f716930):
    versionCode=812710704 minSdk=32 targetSdk=36
    versionName=158.0.8127.107
    timeStamp=2026-12-05 19:42:10
    lastUpdateTime=2026-12-05 19:42:15
    User 0: ceDataInode=4625 installed=true
      firstInstallTime=2026-08-17 20:54:24

Hidden system packages:
  Package [com.example.browser] (84cce63):
    versionCode=694313732 minSdk=26 targetSdk=34
    versionName=133.0.6943.137
    lastUpdateTime=1969-12-31 18:59:59
    User 0: ceDataInode=0 installed=true
      firstInstallTime=1969-12-31 18:59:59
`

// dumpsysTwoPackages has another package's block after the asked one,
// with no section line between them.
const dumpsysTwoPackages = `Packages:
  Package [com.example.app] (1):
    versionName=1.0
  Package [com.example.other] (2):
    versionCode=77 minSdk=21
    lastUpdateTime=2020-01-01 00:00:00
`

func TestPackageInfoQuery(t *testing.T) {
	q, ok := LookupShellQuery("packageInfo")
	if !ok || !q.Supports("android") || q.Supports("ios") || q.Supports("web") || q.Supports("computer") {
		t.Fatalf("packageInfo: %+v %v", q, ok)
	}
	if got := q.Command(map[string]string{"package": "com.example.app"}); got != "dumpsys package 'com.example.app'" {
		t.Errorf("command = %q", got)
	}
	if _, ok := LookupShellQuery("rm"); ok {
		t.Error("rm is on the allowlist")
	}
	if got := ShellQueryNames(); got != "packageInfo" {
		t.Errorf("names = %q", got)
	}
	data, err := q.Parse(dumpsysSingle, map[string]string{"package": "com.example.app"})
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]any{"package": "com.example.app", "versionName": "4.20.3", "versionCode": "4203",
		"firstInstallTime": "2026-10-01 08:00:01", "lastUpdateTime": "2026-11-30 10:12:44"}
	for k, v := range want {
		if data[k] != v {
			t.Errorf("%s = %v, want %v", k, data[k], v)
		}
	}
	if len(data) != len(want) {
		t.Errorf("data = %v", data)
	}
	if _, err := q.Parse("Unable to find package: com.example.gone\n", map[string]string{"package": "com.example.gone"}); err == nil ||
		!errors.Is(err, ErrPackageNotInstalled) || err.Error() != "package com.example.gone is not installed" {
		t.Errorf("not installed: %v", err)
	}
}

func TestShellQueryCheckArgs(t *testing.T) {
	q, _ := LookupShellQuery("packageInfo")
	if err := q.CheckArgs(map[string]string{"package": "com.android.chrome"}); err != nil {
		t.Fatalf("valid: %v", err)
	}
	for _, bad := range []string{"a; reboot", "$(id)", "../x", "-f", "com.example.app; reboot", "com", "com.example.app'", "com..app", "1com.app", "com.example app"} {
		if err := q.CheckArgs(map[string]string{"package": bad}); err == nil || !strings.Contains(err.Error(), "is not valid") {
			t.Errorf("%q: %v", bad, err)
		}
	}
	if err := q.CheckArgs(map[string]string{}); err == nil || err.Error() != "shell packageInfo: package is required" {
		t.Errorf("missing: %v", err)
	}
	if err := q.CheckArgs(map[string]string{"package": ""}); err == nil || !strings.Contains(err.Error(), "package is required") {
		t.Errorf("empty: %v", err)
	}
	if err := q.CheckArgs(map[string]string{"package": "com.example.app", "user": "0", "flags": "x"}); err == nil ||
		err.Error() != "shell packageInfo: unknown argument flags, user (it takes package)" {
		t.Errorf("unknown: %v", err)
	}
}

func TestParsePackageInfo(t *testing.T) {
	for _, tc := range []struct {
		name, out, pkg string
		want           PackageInfo
		notInstalled   bool
	}{
		{name: "single block", out: dumpsysSingle, pkg: "com.example.app",
			want: PackageInfo{"com.example.app", "4.20.3", "4203", "2026-10-01 08:00:01", "2026-11-30 10:12:44"}},
		{name: "updated system package: the installed block wins", out: dumpsysUpdatedSystem, pkg: "com.example.browser",
			want: PackageInfo{"com.example.browser", "158.0.8127.107", "812710704", "2026-08-17 20:54:24", "2026-12-05 19:42:15"}},
		{name: "the block ends at the next package", out: dumpsysTwoPackages, pkg: "com.example.app",
			want: PackageInfo{Package: "com.example.app", VersionName: "1.0"}},
		{name: "headerless: both", out: "    versionCode=10009107 minSdk=24 targetSdk=34\n    versionName=1.16.0\n", pkg: "com.example.app",
			want: PackageInfo{Package: "com.example.app", VersionName: "1.16.0", VersionCode: "10009107"}},
		{name: "headerless: name alone", out: "    versionName=2.2.0\n", pkg: "com.example.app",
			want: PackageInfo{Package: "com.example.app", VersionName: "2.2.0"}},
		{name: "headerless: code alone", out: "    versionCode=42 minSdk=21\n", pkg: "com.example.app",
			want: PackageInfo{Package: "com.example.app", VersionCode: "42"}},
		{name: "headerless: two blocks' lines, the first wins", out: "    versionCode=100 minSdk=24\n    versionName=1.0.0\n    versionCode=200 minSdk=24\n    versionName=0.9\n", pkg: "com.example.app",
			want: PackageInfo{Package: "com.example.app", VersionName: "1.0.0", VersionCode: "100"}},
		{name: "unable to find", out: "Unable to find package: com.example.app\n", pkg: "com.example.app",
			want: PackageInfo{Package: "com.example.app"}, notInstalled: true},
		{name: "no versions", out: "Packages:\n\nQueries:\n", pkg: "com.example.app",
			want: PackageInfo{Package: "com.example.app"}, notInstalled: true},
		{name: "empty values", out: "    versionCode=\n    versionName=\n", pkg: "com.example.app",
			want: PackageInfo{Package: "com.example.app"}, notInstalled: true},
		{name: "a header for another package is headerless", out: "  Package [com.example.other] (2):\n    versionName=3\n", pkg: "com.example.app",
			want: PackageInfo{Package: "com.example.app", VersionName: "3"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := ParsePackageInfo(tc.out, tc.pkg)
			if got != tc.want {
				t.Errorf("info = %+v, want %+v", got, tc.want)
			}
			if (err != nil) != tc.notInstalled || (err != nil && !errors.Is(err, ErrPackageNotInstalled)) {
				t.Errorf("err = %v, want not installed %v", err, tc.notInstalled)
			}
		})
	}
}
