# Releasing Tubora

One workflow dispatch builds everything and publishes a single GitHub release
with all assets attached. There is no separate "create release, then upload"
dance and no release-ID input.

## Cut a release

From a clone of the repo (works in Termux with `gh` installed and logged in):

```bash
gh workflow run release.yml -f version=0.1.0
gh run watch            # follow the build
gh release view v0.1.0  # check the published assets
```

`.github/workflows/release.yml` then:

1. **Android job** — builds the web app, generates the Capacitor Android
   project, stamps `versionName` with the input version, builds
   `assembleRelease` (signed if the secrets below exist, unsigned otherwise),
   and stages it as `Tubora-<version>-android.apk`.
2. **Desktop matrix** — Linux/Windows/macOS electron-builder packages with
   `package.json`'s version set to the input version on the runner.
3. **Publish job** — downloads every artifact and runs
   `gh release create v<version> <all assets>`; if that release already
   exists it uploads with `--clobber` instead, so re-running a failed/partial
   release is safe. The workflow has `permissions: contents: write`.

Bump `version` in `package.json` and add a `CHANGELOG.md` entry in the repo
as part of the release commit; the workflow input is what names the tag and
assets, so keep the two in step.

## Android signing

### Generate a keystore (once, keep it safe)

```bash
keytool -genkeypair -v \
  -keystore tubora-release.keystore \
  -alias tubora \
  -keyalg RSA -keysize 2048 -validity 10000
```

You will be asked for a keystore password and a key password (they may be the
same). **Back this file up somewhere private and offline.** If it is lost,
you can never ship an update that installs over existing installs — users
would have to uninstall first. Never commit the keystore or its passwords:
`*.keystore`, `*.jks` and friends are in `.gitignore`, and they must stay
there.

### Add the GitHub Actions secrets

In the repo: **Settings → Secrets and variables → Actions → New repository
secret**, or with `gh`:

```bash
base64 -w0 tubora-release.keystore | gh secret set ANDROID_KEYSTORE_BASE64
gh secret set ANDROID_KEYSTORE_PASSWORD   # prompts for the value
gh secret set ANDROID_KEY_ALIAS           # e.g. tubora
gh secret set ANDROID_KEY_PASSWORD        # prompts for the value
```

| Secret                       | Value                                             |
| ---------------------------- | ------------------------------------------------- |
| `ANDROID_KEYSTORE_BASE64`    | `base64 -w0` of the `.keystore` file              |
| `ANDROID_KEYSTORE_PASSWORD`  | Keystore password                                 |
| `ANDROID_KEY_ALIAS`          | Key alias (e.g. `tubora`)                         |
| `ANDROID_KEY_PASSWORD`       | Key password                                      |

Both `android.yml` and `release.yml` check for `ANDROID_KEYSTORE_BASE64`:
when present they decode the keystore into the runner's temp directory and
patch a `signingConfigs.tuboraRelease` block (reading the passwords/alias
from environment variables) into the generated `android/app/build.gradle`
before running Gradle. The keystore exists only on the ephemeral runner and
is never uploaded as an artifact. When the secrets are absent, builds still
succeed and produce an unsigned release APK (`app-release-unsigned.apk`),
which Android will refuse to install — the debug APK from `android.yml`
remains the sideloadable test build.

Verify a signed APK:

```bash
apksigner verify --print-certs Tubora-0.1.0-android.apk
```

## Desktop signing

Desktop builds are currently **unsigned** on all three platforms:

- Windows SmartScreen will warn on first run; macOS Gatekeeper will require
  right-click → Open (or `xattr -dr com.apple.quarantine` on the app).
- Fixing this needs a Windows code-signing certificate and an Apple Developer
  ID + notarisation, wired into electron-builder via its standard
  `CSC_LINK` / `CSC_KEY_PASSWORD` / `APPLE_ID` environment variables as
  Actions secrets. Not set up yet; do not commit certificates.

## iOS

There is no signed iOS release path. `android.yml` runs a non-blocking,
unsigned simulator build on a macOS runner purely as a compile check.
Shipping to TestFlight/App Store needs an Apple Developer account, signing
certificates/provisioning profiles as secrets, and a committed-or-generated
Xcode project strategy — future work.
