package com.afcreeper.froggyai;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;

public class MainActivity extends Activity {
    private static final String HOME = "https://froggyai.pages.dev/";
    private static final String CHROME_PACKAGE = "com.android.chrome";

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setStatusBarColor(0xFF0C1512);
        getWindow().setNavigationBarColor(0xFF0C1512);

        Intent chrome = new Intent(Intent.ACTION_VIEW, Uri.parse(HOME));
        chrome.setPackage(CHROME_PACKAGE);
        try {
            startActivity(chrome);
            finish();
        } catch (ActivityNotFoundException e) {
            new AlertDialog.Builder(this)
                .setTitle("Chrome not found")
                .setMessage("Install or enable Google Chrome to open FroggyAI.")
                .setPositiveButton("OK", (dialog, which) -> finish())
                .setOnCancelListener(dialog -> finish())
                .show();
        }
    }
}
