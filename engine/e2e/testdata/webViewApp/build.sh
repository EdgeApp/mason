#!/bin/sh
# Builds webViewApp.apk, the WebView app e2e/androidWebPage.e2e.ts installs,
# with the Android SDK's own tools and no Gradle:
#
#   ANDROID_HOME=<sdk> e2e/testdata/webViewApp/build.sh <output directory>
#
# The newest installed build-tools and platform are used. The APK is signed
# with a key made for it in the output directory.
set -eu

if [ $# -ne 1 ]; then
  echo "usage: $0 <output directory>" >&2
  exit 2
fi
: "${ANDROID_HOME:?set ANDROID_HOME to the Android SDK}"
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$1"
out=$(cd "$1" && pwd)

newest() { ls -d "$1"/* 2>/dev/null | sort -V | tail -n 1; }
tools=$(newest "$ANDROID_HOME/build-tools")
platform=$(newest "$ANDROID_HOME/platforms")
jar=$platform/android.jar
if [ ! -x "$tools/aapt2" ] || [ ! -f "$jar" ]; then
  echo "$0: no build-tools or platform in $ANDROID_HOME" >&2
  exit 1
fi

mkdir -p "$out/classes"
javac --release 11 -classpath "$jar" -d "$out/classes" \
  "$here/src/app/edge/mason/webviewapp/MainActivity.java"
"$tools/d8" --lib "$jar" --min-api 26 --output "$out" \
  "$out/classes/app/edge/mason/webviewapp/MainActivity.class"
"$tools/aapt2" link -I "$jar" --manifest "$here/AndroidManifest.xml" -o "$out/unaligned.apk"
(cd "$out" && zip -q unaligned.apk classes.dex)
"$tools/zipalign" -f 4 "$out/unaligned.apk" "$out/webViewApp.apk"
if [ ! -f "$out/key.jks" ]; then
  keytool -genkeypair -keystore "$out/key.jks" -storepass android -keypass android \
    -alias webViewApp -dname CN=webViewApp -keyalg RSA -keysize 2048 -validity 3650 2>/dev/null
fi
"$tools/apksigner" sign --ks "$out/key.jks" --ks-pass pass:android "$out/webViewApp.apk"
"$tools/apksigner" verify "$out/webViewApp.apk"
echo "$out/webViewApp.apk"
