# FroggyAI for Android

A lightweight Android WebView shell for the existing FroggyAI service at `https://froggyai.pages.dev/`.

The `Build FroggyAI Android APK` GitHub Actions workflow builds a debug APK when Android app files change. Download the `FroggyAI-Android-debug` artifact from the successful workflow run.

Local build (JDK 17 and Android SDK 35 required):

```sh
cd android-app
gradle :app:assembleDebug
```

Output: `app/build/outputs/apk/debug/app-debug.apk`.

This first version requires internet access. Android's system document picker handles file selection; the app does not request broad storage access. External links open in the device browser. This is a debug APK, not a Play Store-signed release.
