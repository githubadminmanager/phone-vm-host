#!/usr/bin/env bash
# build-apk.sh - Builds and signs PhoneVM.apk directly using Android SDK build-tools (zero Maven downloads)
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SDK="${ANDROID_HOME:-/opt/android-sdk}"
BT="$SDK/build-tools/35.0.0"
PLATFORM="$SDK/platforms/android-35/android.jar"

SRC="$APP_DIR/app/src/main"
OUT="$APP_DIR/build"
rm -rf "$OUT"
mkdir -p "$OUT/res_flat" "$OUT/gen" "$OUT/classes" "$OUT/dex"

echo "==> 1. Compiling resources with aapt2..."
"$BT/aapt2" compile --dir "$SRC/res" -o "$OUT/res_flat/res.zip"

echo "==> 2. Linking resources & assets..."
"$BT/aapt2" link \
  -I "$PLATFORM" \
  --manifest "$SRC/AndroidManifest.xml" \
  -A "$SRC/assets" \
  -R "$OUT/res_flat/res.zip" \
  --java "$OUT/gen" \
  -o "$OUT/unaligned.apk" \
  --auto-add-overlay

echo "==> 3. Compiling Java sources..."
javac --release 17 -cp "$PLATFORM" -d "$OUT/classes" \
  "$OUT/gen/com/phonevm/studio/R.java" \
  "$SRC/java/com/phonevm/studio/MainActivity.java"

echo "==> 4. Converting classes to DEX with d8..."
"$BT/d8" --min-api 26 --lib "$PLATFORM" --output "$OUT/dex" \
  $(find "$OUT/classes" -name "*.class")

echo "==> 5. Packaging classes.dex into APK..."
(cd "$OUT/dex" && zip -q "$OUT/unaligned.apk" classes.dex)

echo "==> 6. Zipaligning APK..."
"$BT/zipalign" -f -p 4 "$OUT/unaligned.apk" "$OUT/aligned.apk"

KEYSTORE="$OUT/debug.keystore"
keytool -genkeypair -v \
  -keystore "$KEYSTORE" \
  -storepass android \
  -keypass android \
  -alias phonevm \
  -keyalg RSA \
  -keysize 2048 \
  -validity 10000 \
  -dname "CN=PhoneVM, OU=Studio, O=PhoneVM, L=TelAviv, ST=IL, C=IL" >/dev/null 2>&1

echo "==> 7. Signing APK with apksigner..."
"$BT/apksigner" sign \
  --ks "$KEYSTORE" \
  --ks-pass pass:android \
  --key-pass pass:android \
  --out "$OUT/PhoneVM-v1.0.0.apk" \
  "$OUT/aligned.apk"

"$BT/apksigner" verify --verbose "$OUT/PhoneVM-v1.0.0.apk"
ls -lh "$OUT/PhoneVM-v1.0.0.apk"
